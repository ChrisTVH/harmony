import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

const KEY = /^[0-9a-f]{64}$/u;
const MAX_BYTES = 32 * 1024;
const MAX_ENTRIES = 128;
type Entry = { key: string; label: string };
type StoredEntry = Entry & { unreadable?: true };
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function checkDirectory(path: string, privateStore: boolean): void {
	const info = lstatSync(path);
	if (!info.isDirectory() || info.uid !== process.getuid?.() ||
		(info.mode & (privateStore ? 0o077 : 0o022)) !== 0) {
		throw new Error("Harmony permission storage must be user-owned and not shared or linked.");
	}
}

function directory(home: string, create: boolean): string | undefined {
	if (process.platform !== "linux" || !isAbsolute(home)) {
		throw new Error("Persistent Harmony permissions require a local Linux home.");
	}
	try {
		if (realpathSync(home) !== home) throw new Error("Harmony permission storage requires a physical home path.");
		checkDirectory(home, false);
		let path = home;
		for (const part of [".pi", "harmony", "permissions"]) {
			path = join(path, part);
			if (create) {
				try { mkdirSync(path, { mode: 0o700 }); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
			}
			checkDirectory(path, part === "permissions");
		}
		return path;
	} catch (error) {
		if (!create && missing(error)) return;
		throw error;
	}
}

function readEntry(path: string, key: string): Entry | undefined {
	let fd: number;
	try { fd = openSync(join(path, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
	catch (error) { if (missing(error)) return; throw error; }
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.nlink !== 1 || info.size > MAX_BYTES) {
			throw new Error("Invalid Harmony permission file.");
		}
		const data = Buffer.alloc(MAX_BYTES + 1);
		let size = 0;
		while (size < data.length) {
			const n = readSync(fd, data, size, data.length - size, null);
			if (!n) break;
			size += n;
		}
		if (size > MAX_BYTES) throw new Error("Invalid Harmony permission file.");
		const entry = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)));
		if (entry?.key !== key || typeof entry.label !== "string" || !entry.label ||
			/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entry.label)) throw new Error("Invalid Harmony permission file.");
		return { key, label: entry.label };
	} finally { closeSync(fd); }
}

export function grantStore(home = homedir()) {
	function listAt(path: string): StoredEntry[] {
		const entries: StoredEntry[] = [];
		const dir = opendirSync(path);
		try {
			let count = 0;
			for (let item = dir.readSync(); item; item = dir.readSync()) {
				// Bound work even if an invalid directory contains unrelated files.
				if (++count > MAX_ENTRIES * 2) throw new Error("Harmony permission directory has too many entries.");
				if (!KEY.test(item.name)) continue;
				try {
					const entry = readEntry(path, item.name);
					if (entry) entries.push(entry);
				} catch {
					// Never reuse an invalid record, but don't let one record
					// block revocation of either itself or valid neighbors.
					entries.push({ key: item.name, label: "Unreadable permission: " + item.name, unreadable: true });
				}
			}
		} finally { dir.closeSync(); }
		return entries.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
	}

	return {
		has(key: string): boolean {
			if (!KEY.test(key)) return false;
			const path = directory(home, false);
			return path !== undefined && !!readEntry(path, key);
		},
		save(key: string, label: string): void {
			if (!KEY.test(key) || !label || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) throw new Error("Invalid Harmony permission.");
			const data = JSON.stringify({ key, label });
			if (Buffer.byteLength(data) > MAX_BYTES) throw new Error("Harmony permission is too large to save.");
			const path = directory(home, true)!;
			if (readEntry(path, key)) return;
			if (listAt(path).length >= MAX_ENTRIES) throw new Error("Revoke a saved Harmony permission first.");
			const temp = join(path, ".pending-" + randomUUID());
			const fd = openSync(temp, "wx", 0o600);
			try {
				try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
				try { linkSync(temp, join(path, key)); } finally { unlinkSync(temp); }
			} catch (error) {
				try { unlinkSync(temp); } catch (cleanup) { if (!missing(cleanup)) throw cleanup; }
				if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !readEntry(path, key)) throw error;
			}
		},
		list(): StoredEntry[] {
			const path = directory(home, false);
			return path ? listAt(path) : [];
		},
		revoke(key: string): boolean {
			if (!KEY.test(key)) return false;
			const path = directory(home, false);
			if (!path) return false;
			try { unlinkSync(join(path, key)); return true; }
			catch (error) { if (missing(error)) return false; throw error; }
		},
	};
}

export function exactGrant(scope: unknown, cwd: string, operation: "question" | "read.text" | "list.page",
	request: readonly unknown[], label: string): Entry | undefined {
	if (process.platform !== "linux" || !scope || typeof scope !== "object") return;
	const { project, profile } = scope as { project?: unknown; profile?: unknown };
	if (typeof project !== "string" || !isAbsolute(project) || typeof profile !== "string" ||
		!/^[a-z0-9_-]{1,48}$/u.test(profile)) return;
	try {
		const working = realpathSync(cwd);
		const root = relative(project, working);
		if (root === ".." || root.startsWith(".." + sep) || isAbsolute(root) || realpathSync(project) !== project) return;
		const identity = statSync(project, { bigint: true });
		const workspace = statSync(working, { bigint: true });
		const key = createHash("sha256").update(JSON.stringify([1, project, identity.dev.toString(), identity.ino.toString(),
			profile, working, workspace.dev.toString(), workspace.ino.toString(), operation, request])).digest("hex");
		return { key, label: `${operation} · ${JSON.stringify([project, profile, working])} · ${label}`.replace(
			/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`,
		) };
	} catch { return undefined; }
}
