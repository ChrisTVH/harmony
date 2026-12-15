import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Value } from "typebox/value";
import { parsePatchSyntax } from "../patch/schema.ts";
import { patchSyntaxError } from "../patch/syntax-error.ts";
import { request } from "../transport/request.ts";
import { loadKey } from "./checkpoint-files.ts";
import { continuationRecords } from "./continuation-records.ts";
import { TaskInput, TaskResult, TaskSpec } from "./continuation-task.ts";

async function run(): Promise<void> {
	const input: unknown = JSON.parse(process.env.HARMONY_CONTINUATION_TASK ?? "null");
	if (!Value.Check(TaskInput, input)) throw new Error("Invalid continuation worker identity.");
	const dir = await open("/proc/self/fd/3", constants.O_RDONLY | constants.O_DIRECTORY);
	try {
		const info = await dir.stat({ bigint: true });
		if (info.uid !== BigInt(process.getuid?.() ?? -1) || (info.mode & 0o777n) !== 0o700n) throw new Error("Unsafe continuation directory.");
		const store = continuationRecords(dir, await loadKey(dir, false), input.scope, input.job);
		const spec = await store.read("task-" + input.step, false);
		if (!Value.Check(TaskSpec, spec) || Date.now() >= spec.expires) throw new Error("Invalid or expired continuation task.");
		if (await store.read("backend-started-" + input.step, true) !== undefined ||
			!await store.write("backend-started-" + input.step, spec.operation)) return;
		const actual = await stat(spec.cwd, { bigint: true });
		if (String(actual.dev) !== spec.dev || String(actual.ino) !== spec.ino || process.cwd() !== "/") {
			throw new Error("Continuation workspace changed.");
		}
		const time = Math.min(5000, spec.expires - Date.now());
		if (time <= 0) return;
		const bounded = (text: string): string => new TextDecoder().decode(Buffer.from(text).subarray(0, 4000), { stream: true });
		let outcome: { ok: true; value: string } | { ok: false; message: string };
		try {
			const syntax = parsePatchSyntax(await request("patch.check_syntax", "/", AbortSignal.timeout(time),
				{ params: spec.request, timeoutMs: time }));
			outcome = { ok: true, value: bounded("Syntax check only. No files were checked or changed.\n" + JSON.stringify(syntax)) };
		} catch (error) {
			const message = patchSyntaxError(error);
			if (message === undefined) throw error;
			outcome = { ok: false, message: bounded(message) };
		}
		const result = { operation: spec.operation, at: Date.now(), outcome };
		if (Date.now() < spec.expires && Value.Check(TaskResult, result)) await store.write("task-result-" + input.step, result);
	} finally { await dir.close(); }
}

await run().catch(() => { process.exitCode = 1; });
