import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname } from "node:path";

type Manager = ExtensionContext["sessionManager"];
const PRIMARY_LIMIT = 32 * 1024 * 1024;

export function requireLinearBranch(manager: Manager, anchor: string): void {
	const branch = manager.getBranch();
	const index = branch.findIndex(entry => entry.id === anchor);
	if (index < 0) throw new Error("This secondary session belongs to another primary branch.");
	const active = new Set(branch.slice(index).map(entry => entry.id));
	if (manager.getEntries().some(entry => entry.parentId !== null && active.has(entry.parentId) && !active.has(entry.id))) {
		throw new Error("This secondary session cannot continue across a branch fork.");
	}
}

export function verifyPrimaryJournal(manager: Manager, durable: boolean): void {
	const file = manager.getSessionFile();
	const header = manager.getHeader();
	const uid = process.getuid?.();
	if (!file || !header || uid === undefined) throw new Error("Reusable secondaries require a saved primary session.");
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
			throw new Error("The primary journal changed outside this Pi instance. Reopen it before reusing a secondary.");
		}
		if (durable) {
			const parent = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY);
			try { fsyncSync(parent); } finally { closeSync(parent); }
		}
	} finally { closeSync(fd); }
}
