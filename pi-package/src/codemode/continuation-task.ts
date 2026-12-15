import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { rulesWithoutSavedGrants } from "./authority.ts";
import type { ContinuationRecords } from "./continuation-records.ts";
import { HEX } from "./lexical-protocol.ts";
import { JOB_ID_PATTERN } from "./recovery.ts";

export const SyntaxInput = Type.Object({ patchText: Type.String({ minLength: 1, maxLength: 16_384 }) }, { additionalProperties: false });
export const TaskInput = Type.Object({
	scope: Type.String({ pattern: HEX }), job: Type.String({ pattern: JOB_ID_PATTERN }),
	step: Type.Integer({ minimum: 1, maximum: 8 }),
}, { additionalProperties: false });
export type TaskInput = Static<typeof TaskInput>;
export const TaskSpec = Type.Object({
	cwd: Type.String({ minLength: 1, maxLength: 4096 }),
	dev: Type.String({ pattern: "^[0-9]+$" }), ino: Type.String({ pattern: "^[0-9]+$" }),
	expires: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	request: SyntaxInput, operation: Type.String({ pattern: HEX }),
}, { additionalProperties: false });
export type TaskSpec = Static<typeof TaskSpec>;
export const TaskResult = Type.Object({
	operation: Type.String({ pattern: HEX }), at: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
	outcome: Type.Union([
		Type.Object({ ok: Type.Literal(true), value: Type.String({ maxLength: 4000 }) }, { additionalProperties: false }),
		Type.Object({ ok: Type.Literal(false), message: Type.String({ maxLength: 4000 }) }, { additionalProperties: false }),
	]),
}, { additionalProperties: false });

interface Scheduler { patchText: string; start(): Promise<void> }
const scheduling = new AsyncLocalStorage<Scheduler>();
export function withSyntaxScheduler<T>(scheduler: Scheduler, run: () => T): T {
	return scheduling.run(scheduler, run);
}

export async function scheduleNestedSyntax(patchText: string): Promise<boolean> {
	const active = scheduling.getStore();
	if (!active) return false;
	if (active.patchText !== patchText) throw new Error("The approved syntax request changed.");
	await active.start();
	return true;
}

export async function launchSyntaxTask(
	dir: FileHandle, store: ContinuationRecords, input: TaskInput, spec: TaskSpec, check: () => void,
): Promise<void> {
	check();
	if (!Value.Check(TaskInput, input) || !Value.Check(TaskSpec, spec)) throw new Error("Invalid detached syntax request.");
	if (!process.versions.bun) throw new Error("Detached syntax requires the Harmony Bun runtime.");
	const rules = rulesWithoutSavedGrants(process.env.HARMONY_PERMISSION_RULES);
	const binary = process.env.HARMONY_BIN;
	if (!binary || !isAbsolute(binary)) throw new Error("Detached syntax requires an absolute HARMONY_BIN.");
	if (!await store.write("task-" + input.step, spec)) throw new Error("This detached syntax request already exists.");
	check();
	const worker = fileURLToPath(new URL("./continuation-worker-task.ts", import.meta.url));
	const child = spawn(process.execPath, ["--config=/dev/null", "--no-env-file", "--no-install", worker], {
		detached: true,
		cwd: "/",
		stdio: ["ignore", "ignore", "ignore", dir.fd],
		env: { HARMONY_BIN: binary, HARMONY_PERMISSION_RULES: rules,
			HARMONY_CONTINUATION_TASK: JSON.stringify(input) },
	});
	try {
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.on("error", reject);
		});
	} finally { child.unref(); }
}
