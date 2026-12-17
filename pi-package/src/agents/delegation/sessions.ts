import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Thinking } from "../definitions/generation-fields.ts";
import { anchored, readOperatorFile, withOperatorDirectory } from "../operator-files.ts";
import { verifyPrimaryJournal, verifyJournalAsync } from "../primary/session-journal.ts";
import { requireLinearBranch } from "./primary-journal.ts";

export const SecondarySessionId = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\\s\\S])" });
export const SecondarySessionTitle = Type.String({ minLength: 1, maxLength: 80 });
const MARK = "harmony-secondary-session";
const KEY = ".binding-key";
const LIMIT = 72 * 1024;
const MAX_ROUNDS = 32;
const Directory = [".pi", "harmony", "sessions", "secondary"];
const DateText = Type.String({ minLength: 24, maxLength: 24 });
const Hash = Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" });
const Acknowledgment = Type.Object({
	session_id: SecondarySessionId, round: Type.Integer({ minimum: 1, maximum: MAX_ROUNDS }), digest: Hash,
}, { additionalProperties: false });
const ChildAdmission = Type.Object({
	kind: Type.Literal("child-admitted"), session_id: SecondarySessionId,
	origin: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
}, { additionalProperties: false });
const Common = {
	...Acknowledgment.properties,
	binding: Hash, evidence: Hash,
	title: SecondarySessionTitle,
	created_at: DateText, updated_at: DateText,
};
const Pin = Type.Object({
	provider: Type.String({ minLength: 1, maxLength: 128 }),
	model: Type.String({ minLength: 1, maxLength: 128 }),
	thinking: Thinking,
}, { additionalProperties: false });
const Record = Type.Union([
	Type.Object({ ...Common, task: Type.String({ maxLength: 2048 }), report: Type.String({ maxLength: 8192 }) },
		{ additionalProperties: false }),
	Type.Object({ ...Common, child: Type.Object({ pin: Pin, journal: Hash }, { additionalProperties: false }) },
		{ additionalProperties: false }),
]);
export type ChildPin = Static<typeof Pin>;
type ChildBinding = { initial?: ChildPin; bind(pin: ChildPin): string };


export interface SecondaryContext { task: string; report: string }
interface Round {
	sessionId: string; number: number; title: string; createdAt: string;
	binding: string; branchAnchor: string; previous?: SecondaryContext; previousEvidence?: string;
	child?: { pin: ChildPin; previousJournal?: string };
}
type SessionContext = Pick<ExtensionContext, "sessionManager">;

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function secondarySessionBinding(ctx: SessionContext, home: string, authority: unknown,
	bearer: string | undefined): Promise<string> {
	const bind = await secondarySessionBinder(ctx, home);
	return bind(authority, bearer);
}

export async function secondarySessionBinder(ctx: SessionContext, home: string):
	Promise<(authority: unknown, bearer: string | undefined) => string> {
	const session = ctx.sessionManager.getSessionId();
	const file = ctx.sessionManager.getSessionFile();
	if (!file) throw new Error("Reusable secondaries require a saved primary session.");
	const key = await useDirectory(home, true, async dir => {
		let value = await readOperatorFile(dir, KEY, 64, true, true);
		if (value === undefined) {
			try { await writeOnce(dir, KEY, randomBytes(32).toString("hex")); }
			catch (error) {
				if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST")) throw error;
			}
			value = await readOperatorFile(dir, KEY, 64, false, true);
		}
		if (!Value.Check(Hash, value)) throw new Error("Invalid secondary session binding key.");
		await dir.sync();
		return Buffer.from(value, "hex");
	});
	if (ctx.sessionManager.getSessionId() !== session || ctx.sessionManager.getSessionFile() !== file) {
		throw new Error("The primary session changed while binding a secondary.");
	}
	return (authority, bearer) => createHmac("sha256", key)
		.update(JSON.stringify([session, file, authority, bearer ?? null])).digest("hex");
}

export function assertSecondaryRoundCurrent(ctx: SessionContext, round: Round): void {
	requireLinearBranch(ctx.sessionManager, round.branchAnchor);
	verifyPrimaryJournal(ctx.sessionManager, false);
}

export async function verifySecondaryRoundCurrent(ctx: SessionContext, round: Round): Promise<void> {
	requireLinearBranch(ctx.sessionManager, round.branchAnchor);
	await verifyJournalAsync(ctx.sessionManager, false);
	requireLinearBranch(ctx.sessionManager, round.branchAnchor);
}

function roundName(id: string, round: number, suffix: "json" | "claim"): string {
	if (!Value.Check(SecondarySessionId, id) || !Number.isInteger(round) || round < 1 || round > MAX_ROUNDS) {
		throw new Error("Invalid secondary session round.");
	}
	return id + "." + round + "." + suffix;
}

async function useDirectory<T>(home: string, create: boolean, use: (dir: FileHandle) => Promise<T>): Promise<T> {
	const result = await withOperatorDirectory(home, Directory, false, async dir => {
		if (((await dir.stat({ bigint: true })).mode & 0o777n) !== 0o700n) {
			throw new Error("Secondary sessions require a private directory (0700).");
		}
		return { value: await use(dir) };
	}, create);
	if (!result) throw new Error("Secondary session storage is unavailable.");
	return result.value;
}

async function writeOnce(dir: FileHandle, name: string, text: string, beforePublish: () => void = () => {},
	rollback = false): Promise<void> {
	if (Buffer.byteLength(text) > LIMIT) throw new Error("Secondary session record exceeds its byte limit.");
	const temp = anchored(dir, ".round-" + randomUUID());
	const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
	let published = false;
	try {
		try { await fd.writeFile(text, "utf8"); await fd.sync(); }
		finally { await fd.close(); }
		beforePublish();
		await link(temp, anchored(dir, name));
		published = true;
	} finally {
		try {
			await unlink(temp);
			await dir.sync();
			if (rollback) beforePublish();
		} catch (error) {
			if (rollback && published) { await unlink(anchored(dir, name)); await dir.sync(); }
			throw error;
		}
	}
}

export async function prepareSecondaryRound(ctx: SessionContext, home: string, binding: string | readonly string[],
	id: string | undefined, requestedTitle: string | undefined, child?: ChildBinding): Promise<Round> {
	if (requestedTitle !== undefined && (!requestedTitle.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(requestedTitle))) {
		throw new Error("Invalid secondary session title.");
	}
	await verifyJournalAsync(ctx.sessionManager, false);
	const branchAnchor = ctx.sessionManager.getLeafId();
	if (!branchAnchor) throw new Error("A reusable secondary requires an active primary branch.");
	if (id === undefined && requestedTitle !== undefined && typeof binding === "string") {
		return { sessionId: randomUUID(), number: 1, title: requestedTitle, createdAt: new Date().toISOString(),
			binding, branchAnchor, ...(child?.initial ? { child: { pin: child.initial } } : {}) };
	}
	const checkpoint = ctx.sessionManager.getBranch().findLast(entry =>
		entry.type === "custom" && entry.customType === MARK && Value.Check(Acknowledgment, entry.data) && entry.data.session_id === id);
	if (!checkpoint || checkpoint.type !== "custom" || !Value.Check(Acknowledgment, checkpoint.data)) {
		throw new Error("No such completed secondary session in this primary branch.");
	}
	const ack = checkpoint.data;
	requireLinearBranch(ctx.sessionManager, checkpoint.id);
	if (ack.round === MAX_ROUNDS) throw new Error("This secondary has reached its saved round limit. Start a new child.");
	const nextClaim = roundName(ack.session_id, ack.round + 1, "claim");
	const text = await useDirectory(home, false, async dir => {
		if (await readOperatorFile(dir, nextClaim, 0, true, true) !== undefined) {
			throw new Error("The next secondary round was already admitted; it cannot be replayed.");
		}
		return readOperatorFile(dir, roundName(ack.session_id, ack.round, "json"), LIMIT, true, true);
	});
	requireLinearBranch(ctx.sessionManager, checkpoint.id);
	await verifyJournalAsync(ctx.sessionManager, false);
	if (text === undefined) throw new Error("Incomplete secondary checkpoint. Start a new session rather than retrying the round.");
	const parsed: unknown = JSON.parse(text);
	if (!Value.Check(Record, parsed) || parsed.session_id !== ack.session_id || parsed.round !== ack.round ||
		parsed.digest !== ack.digest) {
		throw new Error("Secondary session no longer matches its approved scope.");
	}
	const { digest: savedDigest, ...payload } = parsed;
	if (savedDigest !== digest(payload)) throw new Error("Secondary session record does not match its checkpoint.");
	const native = "child" in parsed ? parsed.child : undefined;
	if (!native && child) {
		throw new Error("This ID is a legacy secondary checkpoint. Continue it with task under its original scope, or start a new child with prompt.");
	}
	if (native && !child) throw new Error("A native child session requires prompt, not task.");
	if (!(native && child ? parsed.binding === child.bind(native.pin) :
		typeof binding === "string" ? parsed.binding === binding : binding.includes(parsed.binding))) {
		throw new Error("Secondary session no longer matches its approved scope.");
	}
	let reopenAnchor = checkpoint.id;
	if (native) {
		const admitted = ctx.sessionManager.getBranch().find(entry => entry.type === "custom" &&
			entry.customType === MARK && Value.Check(ChildAdmission, entry.data) && entry.data.session_id === id);
		if (admitted?.type !== "custom" || !Value.Check(ChildAdmission, admitted.data)) {
			throw new Error("Secondary session has no authenticated admission on this primary branch.");
		}
		// Older native admissions used the entry's parent as the origin.
		const origin = admitted.data.origin ?? admitted.parentId;
		if (!origin) throw new Error("Secondary session has no originating primary branch.");
		requireLinearBranch(ctx.sessionManager, origin);
		reopenAnchor = origin;
	}
	return { sessionId: parsed.session_id, number: parsed.round + 1, title: requestedTitle ?? parsed.title,
		createdAt: parsed.created_at, binding: parsed.binding, branchAnchor: reopenAnchor,
		...("task" in parsed ? { previous: { task: parsed.task, report: parsed.report }, previousEvidence: parsed.evidence } :
			{ child: { pin: parsed.child.pin, previousJournal: parsed.child.journal } }) };
}

export async function claimSecondaryRound(ctx: SessionContext, home: string, round: Round,
	assertCurrent: () => void = () => {}): Promise<void> {
	const check = (): void => {
		assertCurrent();
		assertSecondaryRoundCurrent(ctx, round);
	};
	await verifySecondaryRoundCurrent(ctx, round);
	await useDirectory(home, true, dir => writeOnce(dir, roundName(round.sessionId, round.number, "claim"), "", check));
	await verifySecondaryRoundCurrent(ctx, round);
	assertCurrent();
}

/** Prevent retention from removing a parent once its first child is admitted. */
export function protectChildParent(pi: Pick<ExtensionAPI, "appendEntry">, ctx: SessionContext,
	round: Round, assertCurrent: () => void): void {
	if (!round.child || round.number !== 1) return;
	assertCurrent();
	assertSecondaryRoundCurrent(ctx, round);
	// This is not a completed acknowledgment and cannot be resumed as one.
	pi.appendEntry(MARK, { kind: "child-admitted", session_id: round.sessionId, origin: round.branchAnchor });
	verifyPrimaryJournal(ctx.sessionManager, true);
	assertCurrent();
}

export async function saveSecondaryRound(pi: Pick<ExtensionAPI, "appendEntry">, ctx: SessionContext, home: string,
	round: Round, context: SecondaryContext, evidence: string, assertCurrent: () => void, childJournal?: string): Promise<void> {
	requireLinearBranch(ctx.sessionManager, round.branchAnchor);
	if (Boolean(round.child) !== (childJournal !== undefined)) throw new Error("Missing secondary journal checkpoint.");
	const value = {
		session_id: round.sessionId, round: round.number, binding: round.binding, evidence, title: round.title,
		created_at: round.createdAt, updated_at: new Date().toISOString(),
		...(round.child ? { child: { pin: round.child.pin, journal: childJournal } } : { task: context.task, report: context.report }),
	};
	const sealed = { ...value, digest: digest(value) };
	if (!Value.Check(Record, sealed)) throw new Error("Invalid secondary session checkpoint.");
	assertCurrent();
	assertSecondaryRoundCurrent(ctx, round);
	pi.appendEntry(MARK, { session_id: sealed.session_id, round: sealed.round, digest: sealed.digest });
	// A crash may leave an unusable checkpoint, but must not publish a report without one.
	verifyPrimaryJournal(ctx.sessionManager, true);
	await useDirectory(home, false, dir => writeOnce(dir, roundName(round.sessionId, round.number, "json"), JSON.stringify(sealed), () => {
		assertCurrent();
		assertSecondaryRoundCurrent(ctx, round);
	}, true));
}

export type SecondaryRound = Round;
