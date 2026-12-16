import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isAgentId } from "../agents/definitions/definition.ts";

const LIMIT = 8192;

export async function loadSkill(id: string, home = homedir()): Promise<string> {
	if (!isAgentId(id)) throw new Error("Invalid Harmony skill ID.");
	const owner = process.getuid?.();
	let dir = home;
	for (const component of ["", ".pi", "harmony", "skills", id]) {
		dir = join(dir, component);
		const info = await lstat(dir);
		if (!info.isDirectory() || info.uid !== owner || (info.mode & 0o022) !== 0) {
			throw new Error("Harmony skills must be stored in operator-owned directories without shared write access.");
		}
	}
	if (await realpath(dir) !== dir) throw new Error("Harmony skill directories cannot be symlinks.");
	const file = await open(join(dir, "SKILL.md"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.uid !== owner || info.nlink !== 1 ||
			(info.mode & 0o022) !== 0 || info.size > LIMIT) {
			throw new Error("Harmony requires a bounded operator-owned SKILL.md.");
		}
		const bytes = Buffer.alloc(LIMIT + 1);
		let total = 0;
		while (total < bytes.length) {
			const { bytesRead } = await file.read(bytes, total, bytes.length - total, total);
			if (!bytesRead) break;
			total += bytesRead;
		}
		if (total > LIMIT) throw new Error("Harmony skill exceeds the size limit.");
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total));
		if (!text.trim() || text.includes("\0")) throw new Error("Harmony skill must contain plain UTF-8 instructions.");
		return text;
	} finally {
		await file.close();
	}
}
