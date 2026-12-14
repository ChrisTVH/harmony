import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { setImmediate as yieldThread } from "node:timers/promises";
import { dirname } from "node:path";

type Manager = ExtensionContext["sessionManager"];
const PRIMARY_LIMIT = 32 * 1024 * 1024;

export function verifyPrimaryJournal(manager: Manager, durable: boolean): void {
	const file = manager.getSessionFile();
	const header = manager.getHeader();
	const uid = process.getuid?.();
	if (!file || !header || uid === undefined) throw new Error("This operation requires a saved primary session.");
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
			(before.mode & 0o022n) !== 0n || before.size > BigInt(PRIMARY_LIMIT)) {
			throw new Error("Unsafe or oversized primary session journal.");
		}
		// Compare the entire journal, not just the latest checkpoint or active leaf.
		let offset = 0;
		const disk = Buffer.alloc(Number(before.size));
		while (offset < disk.length) {
			const bytes = readSync(fd, disk, offset, disk.length - offset, offset);
			if (!bytes) break;
			offset += bytes;
		}
		const expected = [header, ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n";
		if (durable) fsyncSync(fd);
		const after = lstatSync(file, { bigint: true });
		if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
			before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
			offset !== disk.length || !disk.equals(Buffer.from(expected))) {
			throw new Error("The primary journal changed outside this Pi instance. Reopen the session.");
		}
		if (durable) {
			const parent = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
			try { fsyncSync(parent); } finally { closeSync(parent); }
		}
	} finally { closeSync(fd); }
}

/** Code Mode verification yields between chunks and never synchronously waits for disk. */
export async function verifyJournalAsync(manager: Manager, durable: boolean): Promise<void> {
	const path = manager.getSessionFile(), header = manager.getHeader(), uid = process.getuid?.();
	if (!path || !header || uid === undefined) throw new Error("This operation requires a saved primary session.");
	const entries = [header, ...manager.getEntries()];
	const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const before = await fd.stat({ bigint: true });
		if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
			(before.mode & 0o022n) !== 0n || before.size > BigInt(PRIMARY_LIMIT)) {
			throw new Error("Unsafe or oversized primary session journal.");
		}
		const disk = Buffer.alloc(Number(before.size));
		let pos = 0;
		while (pos < disk.length) {
			const { bytesRead } = await fd.read(disk, pos, Math.min(262_144, disk.length - pos), pos);
			if (!bytesRead) throw new Error("Session journal was shortened.");
			pos += bytesRead;
		}
		pos = 0;
		let yielded = 0;
		for (const entry of entries) {
			const line = Buffer.from(JSON.stringify(entry) + "\n");
			if (!line.equals(disk.subarray(pos, pos + line.length))) throw new Error("Session journal diverged.");
			pos += line.length;
			if (pos - yielded >= 262_144) { yielded = pos; await yieldThread(); }
		}
		if (durable) await fd.sync();
		const after = await lstat(path, { bigint: true });
		if (pos !== disk.length || before.dev !== after.dev || before.ino !== after.ino ||
			before.size !== after.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs ||
			manager.getSessionFile() !== path || manager.getEntries().length + 1 !== entries.length) {
			throw new Error("The primary journal changed outside this verification.");
		}
		if (durable) {
			const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
			try { await parent.sync(); } finally { await parent.close(); }
		}
	} finally { await fd.close(); }
}
