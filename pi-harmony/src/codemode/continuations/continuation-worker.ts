import { parentPort, workerData } from "node:worker_threads";
import { EvalFlags } from "quickjs-wasi";
import { Value } from "typebox/value";
import {
  captureCheckpoint,
  openCheckpointVm,
} from "../checkpoints/checkpoint-vm.ts";
import {
  ContinuationInput,
  type ContinuationResult,
} from "./continuation-protocol.ts";
import { lexicalPreview } from "../repl/lexical-preview.ts";

async function step(input: ContinuationInput): Promise<ContinuationResult> {
  const deadline = performance.now() + 8000;
  const { vm, engine } = await openCheckpointVm(
    input.phase === "resume" ? input.snapshot : undefined,
    deadline,
    "continuation",
  );
  try {
    const code =
      input.phase === "start"
        ? `const __harmonyIterator=(function*(){\n${input.code}\n})(); const __harmonyNext=__harmonyIterator.next.bind(__harmonyIterator); __harmonyNext();`
        : `__harmonyNext(${JSON.stringify(input.receipt)});`;
    {
      using result = vm.evalCode(
        code,
        "harmony-continuation.js",
        EvalFlags.STRICT,
      );
      if (result.isProxy) throw new Error("Invalid continuation state.");
      using done = result.getOwnPropertyDescriptor("done")?.value;
      using value = result.getOwnPropertyDescriptor("value")?.value;
      if (!done?.isBool || !value)
        throw new Error("Invalid continuation state.");
      if (input.phase === "resume" && done.toBoolean()) {
        return {
          phase: "complete",
          output: lexicalPreview(value, input.outputBytes),
        };
      }
      if (
        input.phase !== "start" ||
        done.toBoolean() ||
        !value.isString ||
        value.toString() !== "harmony_status"
      ) {
        throw new Error(
          "The script must yield harmony_status once before returning.",
        );
      }
    }
    if (performance.now() >= deadline || vm.executePendingJobs() !== 0)
      throw new Error("Continuation did not reach an idle checkpoint.");
    const snapshot = captureCheckpoint(vm, engine);
    if (!snapshot) throw new Error("Continuation checkpoint is too large.");
    return { phase: "waiting", snapshot };
  } finally {
    vm.dispose();
  }
}

const input: unknown = workerData;
if (parentPort && Value.Check(ContinuationInput, input)) {
  const result = await step(input).catch(() => null);
  parentPort.postMessage(result);
}
