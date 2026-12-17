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
const CHILD_SELECTOR_LIMIT = 64;
const Directory = [".pi", "harmony", "sessions", "secondary"];
const DateText = Type.String({ minLength: 24, maxLength: 24 });
const Hash = Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" });
const Acknowledgment = Type.Object({
	session_id: SecondarySessionId, round: Type.Integer({ minimum: 1, maximum: MAX_ROUNDS }), digest: Hash,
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
export const ChildAdmission = Type.Object({
	kind: Type.Literal("child-admitted"), session_id: SecondarySessionId,
	origin: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9_-]{1,96}(?![\\s\\S])" })),
	scope: Type.Optional(Type.Object({ binding: Hash, title: SecondarySessionTitle, created_at: DateText, pin: Pin },
		{ additionalProperties: false })),
}, { additionalProperties: false });
const Record = Type.Union([
	Type.Object({ ...Common, task: Type.String({ maxLength: 2048 }), report: Type.String({ maxLength: 8192 }) },
		{ additionalProperties: false }),
	Type.Object({ ...Common, child: Type.Object({ pin: Pin, journal: Hash }, { additionalProperties: false }) },
		{ additionalProperties: false }),
]);
export type ChildPin = Static<typeof Pin>;
type ChildBinding = { initial?: ChildPin; recover?: boolean; bind(pin: ChildPin): string };


export interface SecondaryContext { task: string; report: string }
interface Round {
	sessionId: string; number: number; title: string; createdAt: string;
	binding: string; branchAnchor: string; previous?: SecondaryContext; previousEvidence?: string;
	child?: { pin: ChildPin; previousJournal?: string; interrupted?: true; existingAdmission?: true };
}
type SessionContext = Pick<ExtensionContext, "sessionManager">;

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function authenticateOpening(binding: string, id: string, origin: string, title: string, createdAt: string, pin: ChildPin): string {
	return createHmac("sha256", Buffer.from(binding, "hex"))
		.update(JSON.stringify([id, origin, title, createdAt, pin])).digest("hex");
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

function parseRecord(text: string, ack: Static<typeof Acknowledgment>): Static<typeof Record> {
	const parsed: unknown = JSON.parse(text);
	if (!Value.Check(Record, parsed) || parsed.session_id !== ack.session_id || parsed.round !== ack.round ||
		parsed.digest !== ack.digest) {
		throw new Error("Secondary session no longer matches its approved scope.");
	}
	const { digest: savedDigest, ...payload } = parsed;
	if (savedDigest !== digest(payload)) throw new Error("Secondary session record does not match its checkpoint.");
	return parsed;
}

export interface ChildAcknowledgment {
	id: string;
	title: string;
	round: number;
	pin: ChildPin;
	origin: string;
	acknowledgmentId: string;
	acknowledgmentDigest: string;
	journalDigest: string;
}

/** Resolve current native rows only from the parent branch, never from a directory listing. */
export async function childAcknowledgments(ctx: SessionContext, home: string, selectedId?: string): Promise<ChildAcknowledgment[]> {
	const manager = ctx.sessionManager;
	const head = manager.getLeafId(), entries = manager.getEntries();
	const branch = manager.getBranch();
	const origins = new Map<string, { anchor: string; index: number; anchorIndex: number } | undefined>();
	const latest = new Map<string, { index: number; entryId: string; ack: Static<typeof Acknowledgment> } | undefined>();
	const seen = new Map<string, number>();
	const indexes = new Map(branch.map((entry, index) => [entry.id, index]));
	// A child is invalid if a non-active entry branches from its origin or
	// any later active entry. Compute that boundary once for the whole picker.
	let latestFork = -1;
	for (const entry of entries) {
		if (entry.parentId !== null && !indexes.has(entry.id)) {
			latestFork = Math.max(latestFork, indexes.get(entry.parentId) ?? -1);
		}
	}
	for (const [index, entry] of branch.entries()) {
		if (entry.type !== "custom" || entry.customType !== MARK || !entry.data ||
			typeof entry.data !== "object" || !("session_id" in entry.data) ||
			!Value.Check(SecondarySessionId, entry.data.session_id)) continue;
		const id = entry.data.session_id;
		if (selectedId !== undefined && selectedId !== id) continue;
		if ("kind" in entry.data) {
			if (origins.has(id) || !Value.Check(ChildAdmission, entry.data) || latest.has(id)) {
				origins.set(id, undefined);
				continue;
			}
			const anchor = entry.data.origin ?? entry.parentId;
			const found = anchor === null ? undefined : indexes.get(anchor);
			origins.set(id, anchor && found !== undefined && found < index ? { anchor, index, anchorIndex: found } : undefined);
		} else if (Value.Check(Acknowledgment, entry.data)) {
			const expected = (seen.get(id) ?? 0) + 1;
			latest.set(id, expected === entry.data.round ? { index, entryId: entry.id, ack: entry.data } : undefined);
			seen.set(id, expected === entry.data.round ? expected : -1);
		} else {
			seen.set(id, -1);
			latest.set(id, undefined);
		}
	}
	// Bound metadata fan-out for the picker; opening an issued selection
	// is a single direct lookup and remains independent of this window.
	const candidates = [...latest.entries()].filter(([id, entry]) => entry !== undefined && origins.get(id) !== undefined)
		.sort((a, b) => b[1]!.index - a[1]!.index).slice(0, selectedId === undefined ? CHILD_SELECTOR_LIMIT : 1);
	if (!candidates.length) return [];
	return useDirectory(home, false, async dir => {
		const rows: ChildAcknowledgment[] = [];
		for (const [id, marker] of candidates) {
			const origin = origins.get(id);
			if (!marker || !origin || origin.index >= marker.index || latestFork >= origin.anchorIndex) continue;
			try {
				const { ack } = marker;
				const text = await readOperatorFile(dir, roundName(id, ack.round, "json"), LIMIT, true, true);
				if (text === undefined) continue;
				const record = parseRecord(text, ack);
				if (!("child" in record) || !record.title.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(record.title) ||
					[record.child.pin.provider, record.child.pin.model].some(value => !value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))) continue;
				rows.push({
					id, title: record.title, round: ack.round, pin: record.child.pin, origin: origin.anchor,
					acknowledgmentId: marker.entryId, acknowledgmentDigest: ack.digest, journalDigest: record.child.journal,
				});
			} catch { /* A broken private child record is not an inspector candidate. */ }
		}
		if (ctx.sessionManager !== manager || manager.getLeafId() !== head || manager.getEntries().length !== entries.length) {
			throw new Error("The primary branch changed while listing children.");
		}
		return rows;
	}).catch(error => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	});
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
		if (!child?.recover || !id) throw new Error("No such completed secondary session in this primary branch.");
		const admissions = ctx.sessionManager.getBranch().filter(entry => entry.type === "custom" &&
			entry.customType === MARK && Value.Check(ChildAdmission, entry.data) && entry.data.session_id === id);
		const admission = admissions[0];
		if (admissions.length !== 1 || admission?.type !== "custom" || !Value.Check(ChildAdmission, admission.data) ||
			!admission.data.scope || !admission.data.origin) {
			throw new Error("This interrupted first turn has no authenticated child scope.");
		}
		const { scope, origin } = admission.data;
		requireLinearBranch(ctx.sessionManager, origin);
		const binding = child.bind(scope.pin);
		if (scope.binding !== authenticateOpening(binding, id, origin, scope.title, scope.created_at, scope.pin)) {
			throw new Error("Secondary session no longer matches its approved scope.");
		}
		const claim = await useDirectory(home, false, dir => readOperatorFile(dir, roundName(id, 1, "claim"), 0, true, true));
		await verifyJournalAsync(ctx.sessionManager, false);
		requireLinearBranch(ctx.sessionManager, origin);
		return { sessionId: id, number: 1, title: requestedTitle ?? scope.title, createdAt: scope.created_at,
			binding, branchAnchor: origin,
			child: { pin: scope.pin, existingAdmission: true, ...(claim !== undefined ? { interrupted: true } : {}) } };
	}
	const ack = checkpoint.data;
	requireLinearBranch(ctx.sessionManager, checkpoint.id);
	if (ack.round === MAX_ROUNDS) throw new Error("This secondary has reached its saved round limit. Start a new child.");
	const nextClaim = roundName(ack.session_id, ack.round + 1, "claim");
	const { text, interrupted } = await useDirectory(home, false, async dir => {
		const interrupted = await readOperatorFile(dir, nextClaim, 0, true, true) !== undefined;
		if (interrupted && !child?.recover) {
			throw new Error(child
				? "The next secondary round was already admitted; approve a new prompt with recover_interrupted instead of replaying it."
				: "The next secondary round was already admitted; it cannot be replayed.");
		}
		return { text: await readOperatorFile(dir, roundName(ack.session_id, ack.round, "json"), LIMIT, true, true), interrupted };
	});
	requireLinearBranch(ctx.sessionManager, checkpoint.id);
	await verifyJournalAsync(ctx.sessionManager, false);
	if (text === undefined) throw new Error("Incomplete secondary checkpoint. Start a new session rather than retrying the round.");
	const parsed = parseRecord(text, ack);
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
			{ child: { pin: parsed.child.pin, previousJournal: parsed.child.journal, ...(interrupted ? { interrupted: true } : {}) } }) };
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
	if (!round.child || round.child.existingAdmission || round.number !== 1) return;
	assertCurrent();
	assertSecondaryRoundCurrent(ctx, round);
	// This is not a completed acknowledgment and cannot be resumed as one.
	pi.appendEntry(MARK, { kind: "child-admitted", session_id: round.sessionId, origin: round.branchAnchor,
		scope: { binding: authenticateOpening(round.binding, round.sessionId, round.branchAnchor, round.title, round.createdAt, round.child.pin),
			title: round.title, created_at: round.createdAt, pin: round.child.pin } });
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
	const acknowledge = () => {
		assertCurrent();
		assertSecondaryRoundCurrent(ctx, round);
		pi.appendEntry(MARK, { session_id: sealed.session_id, round: sealed.round, digest: sealed.digest });
		verifyPrimaryJournal(ctx.sessionManager, true);
	};
	const publish = () => useDirectory(home, false, dir => writeOnce(dir, roundName(round.sessionId, round.number, "json"), JSON.stringify(sealed), () => {
		assertCurrent();
		assertSecondaryRoundCurrent(ctx, round);
	}, true));
	// Native child state is durable before the parent authenticates it. An
	// interruption in between leaves private, unacknowledged data, not a
	// dangling acknowledgment that hides the last completed exchange.
	if (round.child) { await publish(); acknowledge(); }
	else { acknowledge(); await publish(); }
}

export type SecondaryRound = Round;
