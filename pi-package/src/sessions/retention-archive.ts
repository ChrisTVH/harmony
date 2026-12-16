import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { lstat, link, mkdir, open, opendir, unlink, type FileHandle } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform, Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { anchored, withOperatorDirectory } from "../agents/operator-files.ts";
import type { SessionRetentionPreferences } from "../preferences/schema.ts";
import { SESSION_DIRECTORY } from "./retention-lock.ts";

const DAY = 86_400_000;
const MAX_ENTRIES = 2048;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_ACTIONS = 16;
const MAX_LINK_SCAN_BYTES = 256 * 1024 * 1024;
const NAME = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\.jsonl$/u;
const ARCHIVED = /^([1-9]\d{12})_(.+\.jsonl)\.gz$/u;
const SECONDARY = Buffer.from("harmony-secondary-session");
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

interface Candidate { name: string; source: string; identity: string }
export interface RetentionPlan { archive: Candidate[]; purge: Candidate[]; more: boolean; protected: number }
export interface RetentionActive { id: string; filename: string }
export interface CleanupResult { archived: number; deleted: number; skipped: number; stopped: boolean }

function identity(info: BigIntStats): string {
	return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink, info.mode, info.uid].join(":");
}

function privateRegular(info: BigIntStats): boolean {
	return info.isFile() && Number(info.uid) === process.getuid?.() && info.nlink === 1n &&
		(info.mode & 0o022n) === 0n && info.size > 0n;
}

function privateDirectory(info: BigIntStats): void {
	if (Number(info.uid) !== process.getuid?.() || (info.mode & 0o777n) !== 0o700n) throw new Error("Session retention requires a private directory.");
}

async function names(dir: FileHandle, suffix: string): Promise<string[]> {
	const entries = await opendir("/proc/self/fd/" + dir.fd);
	const result: string[] = [];
	let count = 0;
	for await (const entry of entries) {
		if (++count > MAX_ENTRIES) throw new Error("Session directory exceeds the safe scan limit.");
		if (entry.name.endsWith(suffix)) result.push(entry.name);
	}
	return result.sort();
}

async function statOptional(path: string): Promise<BigIntStats | undefined> {
	try { return await lstat(path, { bigint: true }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function header(dir: FileHandle, name: string, expected: BigIntStats): Promise<{ id: string; parent?: string }> {
	const file = await open(anchored(dir, name), OPEN_FLAGS);
	try {
		if (identity(await file.stat({ bigint: true })) !== identity(expected)) throw new Error("Session changed during scan.");
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await file.read(buf, 0, buf.length, 0);
		const end = buf.subarray(0, bytesRead).indexOf(10);
		if (end < 0) throw new Error("Unreadable session header.");
		const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, end)));
		if (data?.type !== "session" || typeof data.id !== "string" ||
			(data.parentSession !== undefined && typeof data.parentSession !== "string")) throw new Error("Invalid session header.");
		return { id: data.id, parent: data.parentSession };
	} finally { await file.close(); }
}

async function inspect(root: FileHandle, archived: FileHandle | undefined, active: RetentionActive,
	policy: SessionRetentionPreferences, now: number): Promise<RetentionPlan> {
	const files = await names(root, ".jsonl");
	const present = new Set(files);
	const linked = new Set<string>();
	const old: Array<{ item: Candidate; size: number }> = [];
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
			if (info.size > BigInt(MAX_BYTES)) { protectedCount++; continue; }
			old.push({ item: { name, source: name, identity: identity(info) }, size: Number(info.size) });
		} catch { incomplete = true; }
	}
	const purge: Candidate[] = [];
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
	const archive: Candidate[] = [];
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

async function withDirectories<T>(home: string, create: boolean,
	use: (root: FileHandle, archived?: FileHandle) => Promise<T>): Promise<T> {
	const result = await withOperatorDirectory(home, SESSION_DIRECTORY, false, async root => {
		privateDirectory(await root.stat({ bigint: true }));
		const path = anchored(root, "archived");
		if (create) {
			try { await mkdir(path, { mode: 0o700 }); await root.sync(); }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		}
		let archive: FileHandle;
		try { archive = await open(path, OPEN_FLAGS | constants.O_DIRECTORY); }
		catch (error) {
			if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return use(root);
			throw error;
		}
		try {
			privateDirectory(await archive.stat({ bigint: true }));
			return await use(root, archive);
		} finally { await archive.close(); }
	});
	if (result === undefined) throw new Error("Session directory unavailable.");
	return result;
}

export function planRetention(home: string, active: RetentionActive, policy: SessionRetentionPreferences, now: number): Promise<RetentionPlan> {
	return withDirectories(home, false, (root, archived) => inspect(root, archived, active, policy, now));
}

function removeIfUnchanged(dir: FileHandle, item: Candidate, current: () => boolean): boolean {
	const path = anchored(dir, item.name);
	const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!info || identity(info) !== item.identity || !current()) return false;
	unlinkSync(path);
	return true;
}

async function* transcriptChunks(file: FileHandle): AsyncGenerator<Buffer> {
	let offset = 0;
	while (true) {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
		if (!bytesRead) return;
		offset += bytesRead;
		yield buffer.subarray(0, bytesRead);
	}
}

async function usesReusableSecondary(root: FileHandle, item: Candidate, size: number): Promise<boolean> {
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

function fileSink(file: FileHandle): Writable {
	let offset = 0;
	return new Writable({
		write(chunk: Buffer, _encoding, cb) {
			async function writeAll(): Promise<void> {
				for (let written = 0; written < chunk.length;) {
					const { bytesWritten } = await file.write(chunk, written, chunk.length - written, offset);
					if (!bytesWritten) throw new Error("Short archive write.");
					written += bytesWritten;
					offset += bytesWritten;
				}
			}
			void writeAll().then(() => cb(), cb);
		},
	});
}

function sameCopy(a: BigIntStats, b: BigIntStats): boolean {
	// Publication changes ctime and link count, not the inode or compressed bytes.
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs &&
		a.uid === b.uid && a.mode === b.mode;
}

async function archiveOne(root: FileHandle, archive: FileHandle, item: Candidate, current: () => boolean): Promise<boolean> {
	const source = await open(anchored(root, item.name), OPEN_FLAGS);
	try {
		if (identity(await source.stat({ bigint: true })) !== item.identity || !current()) return false;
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
