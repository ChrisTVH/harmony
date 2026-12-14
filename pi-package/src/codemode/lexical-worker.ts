import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { gunzipSync, gzipSync } from "node:zlib";
import { EvalFlags, Intrinsics, QuickJS } from "quickjs-wasi";
import { Value } from "typebox/value";
import { CellInput, MAX_CHECKPOINT, type CellOutput } from "./lexical-protocol.ts";
import { lexicalPreview } from "./lexical-preview.ts";

const MAX_MEMORY_IMAGE = 8 * 1024 * 1024;
type Input = import("typebox").Static<typeof CellInput>;

async function evaluate(input: Input): Promise<CellOutput> {
	const deadline = performance.now() + input.timeoutMs;
	const wasm = await readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")));
	const engine = createHash("sha256").update("harmony-lexical-v1:quickjs-wasi-3.6.2:").update(wasm).digest("hex");
	const opts = { wasm, memoryLimit: 4 * 1024 * 1024, maxStackSize: 256 * 1024,
		intrinsics: Intrinsics.ALL & ~Intrinsics.PROMISE, timezoneOffset: 0, interruptHandler: () => performance.now() >= deadline };
	let vm: QuickJS;
	try {
		if (input.snapshot) {
			if (input.snapshot.engine !== engine) return { ok: false, reason: "incompatible_snapshot" };
			const bytes = gunzipSync(Buffer.from(input.snapshot.encoded, "base64"), { maxOutputLength: MAX_MEMORY_IMAGE });
			const snapshot = QuickJS.deserializeSnapshot(bytes);
			if (snapshot.extensions.length !== 0) return { ok: false, reason: "incompatible_snapshot" };
			vm = await QuickJS.restore(snapshot, opts);
		} else vm = await QuickJS.create(opts);
	} catch { return { ok: false, reason: "incompatible_snapshot" }; }
	try {
		let output: string;
		{
			using value = vm.evalCode(input.code, "harmony-repl.js", EvalFlags.STRICT);
			output = lexicalPreview(value, input.outputBytes);
		}
		if (performance.now() >= deadline || vm.executePendingJobs() !== 0) return { ok: false, reason: "cell_failed" };
		vm.runGC();
		const bytes = QuickJS.serializeSnapshot(vm.snapshot());
		if (bytes.length > MAX_MEMORY_IMAGE) return { ok: false, reason: "checkpoint_limit" };
		const encoded = gzipSync(bytes, { level: 1 }).toString("base64");
		if (encoded.length > MAX_CHECKPOINT) return { ok: false, reason: "checkpoint_limit" };
		return { ok: true, snapshot: { engine, encoded }, output };
	} catch { return { ok: false, reason: "cell_failed" }; }
	finally { vm.dispose(); }
}

const input: unknown = workerData;
if (parentPort && Value.Check(CellInput, input)) {
	const reply = await evaluate(input).catch((): CellOutput => ({ ok: false, reason: "cell_failed" }));
	parentPort.postMessage(reply);
}
