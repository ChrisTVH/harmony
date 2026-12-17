import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { lstat, link, open, unlink, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform, Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { anchored } from "../agents/operator-files.ts";
import type { SessionRetentionPreferences } from "../preferences/schema.ts";
import { ARCHIVED, fileSink, header, identity, MAX_ARCHIVE_SOURCE_NAME, MAX_BYTES, NAME, names, OPEN_FLAGS, privateRegular,
	removeIfUnchanged, restorableSessionHeader, sameCopy, statOptional, transcriptChunks, transcriptHeader, withDirectories, type RetentionFile } from "./retention-files.ts";

const DAY = 86_400_000;

const MAX_ACTIONS = 16;
const MAX_LINK_SCAN_BYTES = 256 * 1024 * 1024;

const SECONDARY = Buffer.from("harmony-secondary-session");

export interface RetentionPlan { archive: RetentionFile[]; purge: RetentionFile[]; more: boolean; protected: number }
export interface RetentionActive { id: string; filename: string }
export interface CleanupResult { archived: number; deleted: number; skipped: number; stopped: boolean }

async function inspect(root: FileHandle, archived: FileHandle | undefined, active: RetentionActive,
	policy: SessionRetentionPreferences, now: number): Promise<RetentionPlan> {
	const files = await names(root, ".jsonl");
	const present = new Set(files);
	const linked = new Set<string>();
	const old: Array<{ item: RetentionFile; size: number }> = [];
	let protectedCount = 0;
	let incomplete = false;
	for (const name of files) {
		const info = await statOptional(anchored(root, name));
		if (!info) continue;
		if (!privateRegular(info)) {
			if (info.isFile() || info.isSymbolicLink()) incomplete = true;
			continue;
		}
		try {
			const metadata = await header(root, name, info);
			if (metadata.parent) {
				linked.add(name);
				linked.add(basename(metadata.parent));
			}
			if (name === active.filename || metadata.id === active.id || NAME.exec(name)?.[1] !== metadata.id ||
				Number(info.mtimeMs) > now - policy.archive_after_days * DAY) continue;
			if (info.size > BigInt(MAX_BYTES) || name.length > MAX_ARCHIVE_SOURCE_NAME || !restorableSessionHeader(metadata, name)) { protectedCount++; continue; }
			old.push({ item: { name, source: name, identity: identity(info) }, size: Number(info.size) });
		} catch { incomplete = true; }
	}
	const purge: RetentionFile[] = [];
	const copies = new Set<string>();
	if (archived) {
		for (const name of await names(archived, ".gz")) {
			const match = ARCHIVED.exec(name);
			const source = match?.[2];
			if (!source || !NAME.test(source)) continue;
			copies.add(source);
			if (present.has(source) || linked.has(source) || source === active.filename ||
				NAME.exec(source)?.[1] === active.id || Number(match?.[1]) > now - policy.delete_after_days * DAY) continue;
			const info = await statOptional(anchored(archived, name));
			if (info && privateRegular(info) && (info.mode & 0o777n) === 0o600n) {
				purge.push({ name, source, identity: identity(info) });
			}
		}
	}
	if (incomplete) throw new Error("Session references could not be verified.");
	const archive: RetentionFile[] = [];
	let more = purge.length > MAX_ACTIONS;
	let scannedBytes = 0;
	for (const { item, size } of old) {
		if (linked.has(item.name) || copies.has(item.name)) { protectedCount++; continue; }
		if (archive.length >= MAX_ACTIONS || scannedBytes + size > MAX_LINK_SCAN_BYTES) { more = true; break; }
		scannedBytes += size;
		if (await usesReusableSecondary(root, item, size)) { protectedCount++; continue; }
		archive.push(item);
	}
	return { archive, purge: purge.slice(0, MAX_ACTIONS), more, protected: protectedCount };
}

export function planRetention(home: string, active: RetentionActive, policy: SessionRetentionPreferences, now: number): Promise<RetentionPlan> {
	return withDirectories(home, false, (root, archived) => inspect(root, archived, active, policy, now));
}

export async function usesReusableSecondary(root: FileHandle, item: RetentionFile, size: number): Promise<boolean> {
	const source = await open(anchored(root, item.name), OPEN_FLAGS);
	try {
		if (identity(await source.stat({ bigint: true })) !== item.identity) throw new Error("Session changed during scan.");
		let tail = Buffer.alloc(0), count = 0;
		for await (const chunk of transcriptChunks(source)) {
			count += chunk.length;
			if (count > size) throw new Error("Session grew during scan.");
			const span = Buffer.concat([tail, chunk]);
			if (span.includes(SECONDARY)) return true;
			tail = span.subarray(Math.max(0, span.length - SECONDARY.length + 1));
		}
		if (count !== size || identity(await source.stat({ bigint: true })) !== item.identity) throw new Error("Session changed during scan.");
		return false;
	} finally { await source.close(); }
}

/** Caller holds the exclusive writer guard and revalidates the reviewed candidate. */
export async function archiveOne(root: FileHandle, archive: FileHandle, item: RetentionFile, current: () => boolean): Promise<boolean> {
	const source = await open(anchored(root, item.name), OPEN_FLAGS);
	try {
		if (identity(await source.stat({ bigint: true })) !== item.identity || !current()) return false;
		if (item.name.length > MAX_ARCHIVE_SOURCE_NAME || !restorableSessionHeader(await transcriptHeader(source), item.name) || !current()) return false;
		const temp = anchored(archive, ".archive-" + randomUUID());
		const dest = await open(temp, "wx+", 0o600);
		const digest = createHash("sha256");
		let inputBytes = 0;
		try {
			await pipeline(Readable.from(transcriptChunks(source)), new Transform({
				transform(chunk: Buffer, _encoding, cb) {
					inputBytes += chunk.length;
					if (inputBytes > MAX_BYTES) return cb(new Error("Session grew beyond its archive limit."));
					digest.update(chunk);
					cb(null, chunk);
				},
			}), createGzip(), fileSink(dest));
			if (identity(await source.stat({ bigint: true })) !== item.identity || !current()) return false;
			await dest.sync();
			const verified = await dest.stat({ bigint: true });
			const recovered = createHash("sha256");
			let outputBytes = 0;
			await pipeline(Readable.from(transcriptChunks(dest)), createGunzip(), new Writable({
				write(chunk: Buffer, _encoding, cb) {
					outputBytes += chunk.length;
					if (outputBytes > inputBytes) return cb(new Error("Archive verification exceeded source length."));
					recovered.update(chunk);
					cb();
				},
			}));
			if (outputBytes !== inputBytes || !recovered.digest().equals(digest.digest())) throw new Error("Archive verification failed.");
			const staged = await lstat(temp, { bigint: true });
			if (!current() || !privateRegular(staged) || identity(staged) !== identity(verified)) return false;
			const name = String(Date.now()).padStart(13, "0") + "_" + item.name + ".gz";
			const path = anchored(archive, name);
			await link(temp, path); // Publish without replacing an existing archive.
			await unlink(temp);
			await archive.sync(); // Never remove the original before the compressed copy is durable.
			const published = lstatSync(path, { bigint: true, throwIfNoEntry: false });
			if (!published || !privateRegular(published) || !sameCopy(published, verified) ||
				!removeIfUnchanged(root, item, current)) return false;
			await root.sync();
			return true;
		} finally {
			try {
				const leftover = await statOptional(temp);
				const original = await dest.stat({ bigint: true });
				if (leftover?.ino === original.ino && leftover.dev === original.dev) await unlink(temp);
			} finally { await dest.close(); }
		}
	} finally { await source.close(); }
}

export async function applyRetention(home: string, active: RetentionActive, policy: SessionRetentionPreferences,
	now: number, approved: RetentionPlan, current: () => boolean): Promise<CleanupResult> {
	const counts = { archived: 0, deleted: 0, skipped: 0, stopped: false };
	if (!current() || !approved.archive.length && !approved.purge.length) return counts;
	return withDirectories(home, approved.archive.length > 0, async (root, archived) => {
		const live = await inspect(root, archived, active, policy, now);
		if (!archived || !current() || JSON.stringify(live) !== JSON.stringify(approved)) return { ...counts, stopped: true };
		for (const item of approved.purge) {
			if (!current()) return { ...counts, stopped: true };
			try {
				if (!await statOptional(anchored(root, item.source)) && removeIfUnchanged(archived, item, current)) {
					counts.deleted++;
					await archived.sync();
				} else counts.skipped++;
			} catch { counts.skipped++; }
		}
		for (const item of approved.archive) {
			if (!current()) return { ...counts, stopped: true };
			try {
				if (await archiveOne(root, archived, item, current)) counts.archived++;
				else counts.skipped++;
			} catch { counts.skipped++; }
		}
		return counts;
	});
}
