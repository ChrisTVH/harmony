import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, statfs, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { anchored } from "../agents/operator-files.ts";

import { ScratchError } from "./errors.ts";
export const FILE_BYTES = 16 * 1024;
export const SCRATCH_ROOT = "/tmp/harmony";
export const IMPORT_BYTES = 8192;
export const IMPORT_FILES = 4;
type ScratchFile = { handle: FileHandle; bytes: number };
const MAX_FILES = 32;
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function hasCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function filePath(path: string): string {
	if (!path.startsWith(SCRATCH_ROOT + "/") || path.length > 240 ||
		!path.slice(SCRATCH_ROOT.length + 1).split("/").every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}(?![\s\S])/u.test(part))) {
		throw new ScratchError("path");
	}
	return path;
}

export function scratchCapacity(fs: { bsize: bigint; bavail: bigint; blocks: bigint }) {
	const availableBytes = Number(fs.bavail * fs.bsize);
	const low = fs.blocks > 0n && fs.bavail * 10n < fs.blocks;
	return { availableBytes, ...(low && {
		warning: "The filesystem backing scratch is almost full. Remove unused test files.",
	}) };
}

/** Operator-selected only; never derived from a model path. */
async function openRoot(root: string): Promise<FileHandle> {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || uid === undefined) throw new ScratchError("unsupported");
	const parent = await open(dirname(root), DIR_FLAGS);
	try {
		const info = await parent.stat();
		const trustworthy = (info.uid === uid && !(info.mode & 0o022)) ||
			(info.uid === 0 && Boolean(info.mode & 0o1000));
		if (!trustworthy) throw new ScratchError("parent");
		const path = anchored(parent, basename(root));
		try { await mkdir(path, { mode: 0o700 }); }
		catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
		const dir = await open(path, DIR_FLAGS);
		try {
			const stat = await dir.stat();
			if (stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw new ScratchError("private");
			return dir;
		} catch (error) {
			await dir.close();
			throw error;
		}
	} finally { await parent.close(); }
}

export class ScratchStore {
	private readonly files = new Map<string, ScratchFile>();
	private root?: FileHandle;
	private tail = Promise.resolve();
	private retired = false;

	constructor(private readonly location = SCRATCH_ROOT) {}

	private run<T>(work: () => Promise<T>): Promise<T> {
		const operation = this.tail.then(async () => {
			if (this.retired) throw new ScratchError("closed");
			return work();
		});
		this.tail = operation.then(() => {}, () => {});
		return operation;
	}

	async close(): Promise<void> {
		this.retired = true;
		await this.tail;
		// Clear the references before awaiting, so repeated shutdown events cannot close twice.
		const handles = [...this.files.values()].map(file => file.handle);
		if (this.root) handles.push(this.root);
		this.files.clear();
		this.root = undefined;
		await Promise.allSettled(handles.map(handle => handle.close()));
	}

	capacity() {
		return this.run(async () => {
			const dir = this.root ??= await openRoot(this.location);
			const base = { files: this.files.size, maxFiles: MAX_FILES };
			try {
				const fs = await statfs("/proc/self/fd/" + dir.fd, { bigint: true });
				return { ...base, ...scratchCapacity(fs) };
			} catch {
				return { ...base, availableBytes: null, warning: "The free space for scratch could not be determined." };
			}
		});
	}

	list() {
		return this.run(async () => [...this.files].sort(([a], [b]) => a.localeCompare(b))
			.map(([path, file]) => ({ path, bytes: file.bytes })));
	}

	private async readFile(file: ScratchFile): Promise<string> {
		const bytes = Buffer.alloc(file.bytes);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await file.handle.read(bytes, offset, bytes.length - offset, offset);
			if (bytesRead === 0) throw new ScratchError("failed");
			offset += bytesRead;
		}
		return bytes.toString("utf8");
	}

	read(path: string): Promise<string> {
		return this.run(async () => {
			const file = this.files.get(filePath(path));
			if (!file) throw new ScratchError("missing");
			return this.readFile(file);
		});
	}

	snapshot(paths: readonly string[]) {
		return this.run(async () => {
			if (paths.length < 1 || paths.length > IMPORT_FILES || new Set(paths).size !== paths.length) {
				throw new Error("Select 1 to 4 distinct scratch input files.");
			}
			const selected = paths.map(path => {
				const file = this.files.get(filePath(path));
				if (!file) throw new ScratchError("missing");
				return { path, file };
			});
			if (selected.reduce((sum, entry) => sum + entry.file.bytes, 0) > IMPORT_BYTES) {
				throw new Error("Terminal scratch inputs exceed 8 KiB total.");
			}
			const items = [];
			for (const { path, file } of selected) {
				items.push({ path: path.slice(SCRATCH_ROOT.length + 1), text: await this.readFile(file) });
			}
			const assertCurrent = () => {
				if (this.retired || selected.some(({ path, file }) => this.files.get(path) !== file)) {
					throw new Error("A selected scratch input changed. Review the command again.");
				}
			};
			assertCurrent();
			return { items, assertCurrent };
		});
	}

	assertAvailable(path: string): void {
		path = filePath(path);
		if (this.retired || this.files.has(path) || [...this.files.keys()].some(
			file => file.startsWith(path + "/") || path.startsWith(file + "/"),
		)) throw new Error("Choose a new, unused scratch destination.");
	}

	write(path: string, text: string, assertCurrent: () => void = () => {}): Promise<void> {
		return this.run(async () => {
			assertCurrent();
			path = filePath(path);
			const bytes = Buffer.byteLength(text);
			if (bytes > FILE_BYTES || text.includes("\0")) throw new ScratchError("text");
			const existing = this.files.get(path);
			if (!existing && this.files.size >= MAX_FILES) throw new ScratchError("count");
			if (!existing && [...this.files.keys()].some(file => file.startsWith(path + "/") || path.startsWith(file + "/"))) {
				throw new ScratchError("conflict");
			}
			let file: FileHandle | undefined;
			try {
				const dir = this.root ??= await openRoot(this.location);
				// Never write content to a named file. The kernel reclaims this on close or process death.
				const temp = anchored(dir, "empty-" + randomUUID());
				file = await open(temp, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
				await unlink(temp);
				const info = await file.stat();
				if (!info.isFile() || info.nlink !== 0 || info.size !== 0) throw new ScratchError("failed");
				await file.writeFile(text, "utf8");
				// Filesystems with delayed allocation may report ENOSPC only when syncing.
				await file.datasync();
				if (this.retired) throw new ScratchError("closed");
				assertCurrent();
				this.files.set(path, { handle: file, bytes });
				file = undefined;
			} catch (error) {
				if (hasCode(error, "ENOSPC") || hasCode(error, "EDQUOT")) {
					throw new ScratchError("full");
				}
				throw error;
			} finally {
				if (file) await file.close();
			}
			if (existing) await existing.handle.close();
		});
	}

	remove(path: string, assertCurrent: () => void = () => {}): Promise<boolean> {
		return this.run(async () => {
			assertCurrent();
			path = filePath(path);
			const old = this.files.get(path);
			if (!old) return false;
			this.files.delete(path);
			await old.handle.close();
			return true;
		});
	}
}
