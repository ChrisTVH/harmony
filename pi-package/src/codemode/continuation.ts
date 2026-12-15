import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { rm, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { anchored, withOperatorDirectory } from "../agents/operator-files.ts";
import { verifyJournalAsync } from "../agents/session-journal.ts";
import { physicalDestination } from "../interaction/delivery.ts";
import { advanceAsync, AsyncProgram, AsyncReceipt, MAX_ASYNC_CALLS, type AsyncJournal, type AsyncToolName } from "./async-continuation.ts";
import { digest, loadKey } from "./checkpoint-files.ts";
import { publishReplCheckpoint } from "./checkpoint.ts";
import { pruneContinuations } from "./continuation-retention.ts";
import { continuationRecords } from "./continuation-records.ts";
import { launchSyntaxTask, TaskResult, TaskSpec, withSyntaxScheduler } from "./continuation-task.ts";
import { stepContinuation } from "./continuation-runtime.ts";
import { HEX, Snapshot } from "./lexical-protocol.ts";
import { JOB_ID_PATTERN } from "./recovery.ts";
import type { ScriptSource } from "./source.ts";

const MARK = "harmony-codemode-continuation-v1";
const ID = Type.String({ pattern: JOB_ID_PATTERN });
const Key = Type.String({ pattern: HEX });
const Marker = Type.Object({
	id: ID, scope: Key, prepared: Key,
	deadline: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
}, { additionalProperties: false });
type Marker = Static<typeof Marker>;
const Generator = Type.Object({ snapshot: Snapshot, outputBytes: Type.Integer({ minimum: 1, maximum: 4000 }) }, { additionalProperties: false });
const Prepared = Type.Union([Generator, AsyncProgram]);
const Fingerprint = Type.String({ minLength: 1, maxLength: 512 });
const Text = Type.String({ maxLength: 4000 });

type Context = Pick<ExtensionContext, "cwd" | "sessionManager"> & { readonly model?: unknown };
interface Operations {
	allowed(name: AsyncToolName): boolean;
	syntax(patchText: string, signal: AbortSignal): Promise<void>;
}
type StatusCall = (id: string, signal: AbortSignal) => Promise<string>;

interface Records extends AsyncJournal {
	launch(step: number, spec: Static<typeof TaskSpec>, check: () => void): Promise<void>;
	prepare(value: Static<typeof Prepared>): Promise<string>;
	prepared(expected: string): Promise<Static<typeof Prepared>>;
	claim(): Promise<boolean>;
	result(): Promise<string | undefined>;
	recordResult(value: string): Promise<void>;
	finished(): Promise<string | undefined>;
	recordFinished(value: string): Promise<void>;
}

function records(dir: FileHandle, key: string, scope: string, id: string): Records {
	const { read, write, prepare } = continuationRecords(dir, key, scope, id);
	async function text(stage: string): Promise<string | undefined> {
		const value = await read(stage, true);
		if (value === undefined || Value.Check(Text, value)) return value;
		throw new Error("Invalid continuation receipt.");
	}
	async function record(stage: string, value: string): Promise<void> {
		if (!Value.Check(Text, value)) throw new Error("The continuation receipt exceeds its budget.");
		if (!await write(stage, value) && await text(stage) !== value) throw new Error("Conflicting continuation receipt.");
	}
	return {
		prepare,
		async prepared(expected) {
			const value = await read("prepared", false, expected);
			if (!Value.Check(Prepared, value)) throw new Error("Invalid continuation checkpoint.");
			return value;
		},
		async fingerprint(value) {
			if (!Value.Check(Fingerprint, value)) throw new Error("Invalid continuation VM fingerprint.");
			const saved = await read("fingerprint", true);
			if (saved === value) return;
			if (saved !== undefined || (!await write("fingerprint", value) && await read("fingerprint", false) !== value)) {
				throw new Error("The continuation VM changed.");
			}
		},
		async receipts() {
			const result: AsyncReceipt[] = [];
			let gap = false;
			for (let id = 1; id <= MAX_ASYNC_CALLS; id++) {
				const value = await read("receipt-" + id, true);
				if (value === undefined) { gap = true; continue; }
				if (gap || !Value.Check(AsyncReceipt, value)) throw new Error("Invalid asynchronous continuation transcript.");
				result.push(value);
			}
			return result;
		},
		claimStep: (id, operation) => write("issued-" + id, operation),
		async pending(step, operation) {
			if (await read("issued-" + step, false) !== operation) throw new Error("The continuation claim belongs to another request.");
			const spec = await read("task-" + step, true);
			if (spec === undefined) return "indeterminate";
			if (!Value.Check(TaskSpec, spec) || spec.operation !== operation) throw new Error("Invalid detached continuation request.");
			const result = await read("task-result-" + step, true);
			if (result === undefined) return spec.expires > Date.now() ? "waiting" : "indeterminate";
			if (!Value.Check(TaskResult, result) || result.operation !== operation) throw new Error("Invalid detached continuation receipt.");
			return result;
		},
		launch: (step, spec, check) => launchSyntaxTask(dir, { read, write, prepare }, { scope, job: id, step }, spec, check),
		async recordStep(id, value) {
			if (!Value.Check(AsyncReceipt, value) || !await write("receipt-" + id, value)) {
				throw new Error("Could not confirm the asynchronous continuation receipt.");
			}
		},
		claim: () => write("issued", null),
		result: () => text("result"),
		recordResult: value => record("result", value),
		finished: () => text("finished"),
		recordFinished: value => record("finished", value),
	};
}

function bounded(text: string): string {
	return new TextDecoder().decode(Buffer.from(text).subarray(0, 4000), { stream: true });
}

export async function runContinuation(
	pi: Pick<ExtensionAPI, "appendEntry">, ctx: Context, rules: string | undefined, source: ScriptSource,
	check: () => void, turn: AbortSignal, call: StatusCall, home = homedir(), operations?: Operations,
): Promise<unknown> {
	const mode = source.continuation;
	const path = ctx.sessionManager.getSessionFile();
	const leaf = ctx.sessionManager.getLeafId();
	const model = physicalDestination(ctx.model);
	if (!mode || !path || !leaf || !model || !rules) throw new Error("The continuation needs a verified primary session.");
	const session = digest(JSON.stringify([ctx.sessionManager.getSessionId(), path]));
	const cwd = realpathSync(ctx.cwd);
	const stat = statSync(cwd, { bigint: true });
	const scope = digest(JSON.stringify([session, cwd, String(stat.dev), String(stat.ino), model, rules]));
	const directory = [".pi", "harmony", "codemode", "continuations", session];
	const supported: readonly AsyncToolName[] = ["harmony_status", "harmony_check_patch_syntax"];
	const tools = supported.filter(name => operations ? operations.allowed(name) : name === "harmony_status");
	const checkOperation = (name: AsyncToolName): void => {
		if (!(operations ? operations.allowed(name) : name === "harmony_status")) throw new Error("The continuation operation is no longer permitted.");
	};

	const allowed = (): void => {
		turn.throwIfAborted();
		check();
	};
	const fence = (): void => {
		allowed();
		if (ctx.sessionManager.getLeafId() !== leaf || ctx.sessionManager.getSessionFile() !== path) {
			throw new Error("The active session changed during continuation.");
		}
	};
	async function use<T>(id: string, create: boolean, action: (store: Records) => Promise<T>): Promise<T> {
		const value = await withOperatorDirectory(home, [...directory, id], false, async dir => {
			if (((await dir.stat({ bigint: true })).mode & 0o777n) !== 0o700n) throw new Error("Continuation storage must be private.");
			return action(records(dir, await loadKey(dir, create), scope, id));
		}, create);
		if (value === undefined) throw new Error("Continuation storage is unavailable.");
		return value;
	}
	fence();
	await verifyJournalAsync(ctx.sessionManager, false);
	fence();
	const branch = ctx.sessionManager.getBranch();
	const markers = branch.flatMap(entry => entry.type === "custom" && entry.customType === MARK &&
		Value.Check(Marker, entry.data) && entry.data.scope === scope ? [entry.data] : []);
	if (mode === "list") return markers.filter(record => record.deadline > Date.now()).map(({ id, deadline }) => ({ id, deadline }));
	if (mode === "start" || mode === "async") {
		const startedAt = Date.now();
		const deadline = startedAt + source.timeoutMs;
		const signal = AbortSignal.any([turn, AbortSignal.timeout(source.timeoutMs)]);
		let program: Static<typeof Prepared>;
		if (mode === "async") {
			if (!tools.length) throw new Error("No read-only continuation operations are available.");
			program = { kind: "async", code: source.code, outputBytes: source.outputBytes, startedAt, seed: randomBytes(4).readUInt32LE(), tools };
		} else {
			checkOperation("harmony_status");
			const first = await stepContinuation({ phase: "start", code: source.code, outputBytes: source.outputBytes }, signal);
			if (first.phase !== "waiting") throw new Error("The interpreter did not checkpoint at a supported operation.");
			program = { snapshot: first.snapshot, outputBytes: source.outputBytes };
		}
		fence();
		signal.throwIfAborted();
		await withOperatorDirectory(home, directory, false, async dir => {
			if (await pruneContinuations(dir) >= 16) throw new Error("Continuation quota reached; let earlier checkpoints expire.");
		}, true);
		const id = randomUUID();
		let attempted = false;
		try {
			const prepared = await use(id, true, store => store.prepare(program));
			const marker = { id, scope, prepared, deadline };
			const result = await publishReplCheckpoint({ appendEntry(type, data) {
				attempted = true;
				pi.appendEntry(type, data);
			} }, ctx.sessionManager, MARK, marker, () => { fence(); signal.throwIfAborted(); }, allowed);
			if (result !== "saved") return { id, state: "unconfirmed", message: "Reopen the session before using the checkpoint." };
			return { id, state: "checkpointed", deadline };
		} catch (error) {
			if (!attempted) await withOperatorDirectory(home, directory, false, async dir => {
				await rm(anchored(dir, id), { recursive: true, force: true });
				await dir.sync();
			}).catch(() => {});
			throw error;
		}
	}
	const matches = markers.filter(marker => marker.id === mode);
	const marker = matches.length === 1 ? matches[0] : undefined;
	if (!marker || marker.deadline <= Date.now()) throw new Error("No unexpired continuation in the active branch and scope.");
	const signal = AbortSignal.any([turn, AbortSignal.timeout(Math.max(1, marker.deadline - Date.now()))]);
	const live = (): void => {
		fence();
		signal.throwIfAborted();
		if (Date.now() >= marker.deadline) throw new Error("The continuation expired.");
	};
	return use(marker.id, false, async store => {
		const prepared = await store.prepared(marker.prepared);
		live();
		const declared: readonly AsyncToolName[] = "kind" in prepared ? prepared.tools ?? ["harmony_status"] : ["harmony_status"];
		const checkCatalogue = (): void => { for (const name of declared) checkOperation(name); };
		checkCatalogue();
		const done = await store.finished();
		live();
		checkCatalogue();
		if (done !== undefined) return { id: marker.id, state: "completed", output: done };
		if ("kind" in prepared) {
			const next = await advanceAsync(prepared, store, live, signal, async (step, request, identity, active) => {
				if (request.name === "harmony_status") return { kind: "result", value: await call(marker.id + "/" + step, active) };
				if (!operations) throw new Error("Detached syntax is unavailable.");
				let launched = false;
				await withSyntaxScheduler({ patchText: request.args.patchText, async start() {
					await store.launch(step, { cwd, dev: String(stat.dev), ino: String(stat.ino), request: request.args,
						operation: identity, expires: Math.min(marker.deadline, Date.now() + 10_000) },
						() => { live(); active.throwIfAborted(); checkOperation(request.name); });
					launched = true;
				} }, () => operations.syntax(request.args.patchText, active));
				if (!launched) throw new Error("Pi did not admit the detached syntax operation.");
				return { kind: "scheduled" };
			}, checkOperation);
			live();
			if (next.state === "completed") await store.recordFinished(next.output);
			live();
			checkCatalogue();
			return { id: marker.id, ...next };
		}
		let receipt = await store.result();
		live();
		if (receipt === undefined) {
			if (!await store.claim()) return { id: marker.id, state: "indeterminate", message: "The operation was already issued or its outcome is not confirmed; it will not run again." };
			live();
			receipt = bounded(await call(marker.id, signal));
			live();
			await store.recordResult(receipt);
		}
		live();
		const last = await stepContinuation({ phase: "resume", snapshot: prepared.snapshot, receipt, outputBytes: prepared.outputBytes }, signal);
		live();
		if (last.phase !== "complete") throw new Error("The interpreter did not finish after its approved operation.");
		await store.recordFinished(last.output);
		live();
		return { id: marker.id, state: "completed", output: last.output };
	});
}
