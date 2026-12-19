import { parentPort, workerData } from "node:worker_threads";
import { EvalFlags, type QuickJS } from "quickjs-wasi";
import { Value } from "typebox/value";
import { CellInput, type CellOutput } from "./lexical-protocol.ts";
import {
  captureCheckpoint,
  openCheckpointVm,
} from "../checkpoints/checkpoint-vm.ts";
import { lexicalPreview } from "./lexical-preview.ts";

type Input = import("typebox").Static<typeof CellInput>;

async function evaluate(input: Input): Promise<CellOutput> {
  const deadline = performance.now() + input.timeoutMs;
  let vm: QuickJS;
  let engine: string;
  try {
    ({ vm, engine } = await openCheckpointVm(input.snapshot, deadline));
  } catch {
    return { ok: false, reason: "incompatible_snapshot" };
  }
  try {
    let output: string;
    {
      using value = vm.evalCode(
        input.code,
        "harmony-repl.js",
        EvalFlags.STRICT,
      );
      output = lexicalPreview(value, input.outputBytes);
    }
    if (performance.now() >= deadline || vm.executePendingJobs() !== 0)
      return { ok: false, reason: "cell_failed" };
    const snapshot = captureCheckpoint(vm, engine);
    return snapshot
      ? { ok: true, snapshot, output }
      : { ok: false, reason: "checkpoint_limit" };
  } catch {
    return { ok: false, reason: "cell_failed" };
  } finally {
    vm.dispose();
  }
}

const input: unknown = workerData;
if (parentPort && Value.Check(CellInput, input)) {
  const reply = await evaluate(input).catch((): CellOutput => ({
    ok: false,
    reason: "cell_failed",
  }));
  parentPort.postMessage(reply);
}
