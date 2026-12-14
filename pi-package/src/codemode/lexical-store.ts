import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, realpathSync, statSync } from "node:fs";
import { link, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { anchored, readOperatorFile, withOperatorDirectory } from "../agents/operator-files.ts";
import { verifyJournalAsync } from "../agents/session-journal.ts";
import { physicalDestination } from "../interaction/delivery.ts";
import { HEX, MAX_CHECKPOINT, Snapshot } from "./lexical-protocol.ts";
import { publishReplCheckpoint, type CheckpointStatus } from "./checkpoint.ts";

const MARK = "harmony-codemode-lexical-v1";
const Key = Type.String({ pattern: HEX });
const Marker = Type.Object({ scope: Key, blob: Key }, { additionalProperties: false });
const Signed = Type.Object({ snapshot: Snapshot, seal: Key }, { additionalProperties: false });
const LIMIT = MAX_CHECKPOINT + 1024;
const MAX_IMAGES = 128;
type Context = Pick<ExtensionContext, "cwd" | "sessionManager"> & { readonly model?: unknown };

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function sign(key: string, scope: string, snapshot: Snapshot): string {
	return createHmac("sha256", Buffer.from(key, "hex")).update(scope)
		.update(snapshot.engine).update(snapshot.encoded).digest("hex");
}

function exists(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

async function writeOnce(dir: FileHandle, name: string, value: string): Promise<boolean> {
	const temp = anchored(dir, ".tmp-" + randomUUID());
	const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	try {
		try { await file.writeFile(value, "utf8"); await file.sync(); }
		finally { await file.close(); }
		try { await link(temp, anchored(dir, name)); }
		catch (error) { if (exists(error)) return false; throw error; }
		return true;
	} finally {
		await unlink(temp);
		await dir.sync();
	}
}

async function loadKey(dir: FileHandle, create: boolean): Promise<string> {
	let key = await readOperatorFile(dir, ".seal-key", 64, true, true);
	if (key === undefined && create) {
		await writeOnce(dir, ".seal-key", randomBytes(32).toString("hex"));
		key = await readOperatorFile(dir, ".seal-key", 64, false, true);
	}
	if (!Value.Check(Key, key)) throw new Error("The lexical REPL checkpoint key is unavailable.");
	return key;
}

export async function openLexicalCell(
	pi: Pick<ExtensionAPI, "appendEntry">, ctx: Context, rules: string | undefined, check: () => void, home = homedir(),
): Promise<{ snapshot?: Snapshot; save(value: Snapshot): Promise<CheckpointStatus> }> {
	check();
	const model = physicalDestination(ctx.model);
	const path = ctx.sessionManager.getSessionFile();
	const leaf = ctx.sessionManager.getLeafId();
	if (!model || !path || !leaf || !rules) throw new Error("The lexical REPL requires a verified model, profile and saved session.");
	const cwd = realpathSync(ctx.cwd);
	const stat = statSync(cwd, { bigint: true });
	const session = digest(JSON.stringify([ctx.sessionManager.getSessionId(), path]));
	const directory = [".pi", "harmony", "codemode", "lexical", session];
	const scope = digest(JSON.stringify([session, cwd, String(stat.dev), String(stat.ino), model, rules]));
	const fence = (): void => {
		check();
		if (ctx.sessionManager.getLeafId() !== leaf) throw new Error("The active history changed during the lexical REPL cell.");
	};
	async function use<T>(create: boolean, callback: (dir: FileHandle) => Promise<T>): Promise<T> {
		const value = await withOperatorDirectory(home, directory, false, async dir => {
			if (((await dir.stat({ bigint: true })).mode & 0o777n) !== 0o700n) {
				throw new Error("Lexical REPL storage must be private.");
			}
			return callback(dir);
		}, create);
		if (value === undefined) throw new Error("Lexical REPL storage is unavailable.");
		return value;
	}
	await verifyJournalAsync(ctx.sessionManager, false);
	fence();
	let snapshot: Snapshot | undefined;
	let previous: string | undefined;
	for (const entry of ctx.sessionManager.getBranch().toReversed()) {
		if (entry.type !== "custom" || entry.customType !== MARK) continue;
		if (!Value.Check(Marker, entry.data)) throw new Error("Invalid lexical REPL checkpoint marker.");
		if (entry.data.scope !== scope) continue;
		const { blob } = entry.data;
		previous = blob;
		snapshot = await use(false, async dir => {
			const key = await loadKey(dir, false);
			const serialized = await readOperatorFile(dir, blob + ".snap", LIMIT, false, true);
			if (serialized === undefined || digest(serialized) !== blob) throw new Error("Lexical REPL checkpoint is missing or changed.");
			const record: unknown = JSON.parse(serialized);
			if (!Value.Check(Signed, record) ||
				!timingSafeEqual(Buffer.from(record.seal, "hex"), Buffer.from(sign(key, scope, record.snapshot), "hex"))) {
				throw new Error("Lexical REPL checkpoint authentication failed.");
			}
			return record.snapshot;
		});
		fence();
		break;
	}
	return {
		snapshot,
		async save(value) {
			fence();
			if (!Value.Check(Snapshot, value)) throw new Error("Invalid lexical REPL worker checkpoint.");
			const blob = await use(true, async dir => {
				const key = await loadKey(dir, true);
				const serialized = JSON.stringify({ snapshot: value, seal: sign(key, scope, value) });
				const blob = digest(serialized);
				if (blob === previous) return blob;
				const name = blob + ".snap";
				const names = await readdir("/proc/self/fd/" + dir.fd);
				if (!names.includes(name) && names.filter(item => item.endsWith(".snap")).length >= MAX_IMAGES) {
					throw new Error("Lexical REPL checkpoint quota reached for this session.");
				}
				fence();
				if (!await writeOnce(dir, name, serialized)) {
					if (await readOperatorFile(dir, name, LIMIT, false, true) !== serialized) {
						throw new Error("Existing lexical REPL checkpoint does not match.");
					}
				}
				return blob;
			});
			if (blob === previous) {
				fence();
				return "unchanged";
			}
			return publishReplCheckpoint(pi, ctx.sessionManager, MARK, { scope, blob }, fence, check);
		},
	};
}
