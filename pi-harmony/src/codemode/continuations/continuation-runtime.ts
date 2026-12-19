import { Worker } from "node:worker_threads";
import { Value } from "typebox/value";
import {
  type ContinuationInput,
  ContinuationResult,
} from "./continuation-protocol.ts";

let active = false;

export async function stepContinuation(
  input: ContinuationInput,
  signal: AbortSignal,
): Promise<ContinuationResult> {
  signal.throwIfAborted();
  if (active) throw new Error("Another continuation is running.");
  active = true;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./continuation-worker.ts", import.meta.url), {
      env: {},
      workerData: input,
    });
  } catch {
    active = false;
    throw new Error("Could not start the continuation worker.");
  }
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (result?: ContinuationResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      void worker.terminate().catch(() => {});
      if (!result)
        reject(new Error("Continuation step failed or was interrupted."));
      else worker.once("exit", () => resolve(result));
    };
    const abort = (): void => finish();
    const timer = setTimeout(abort, 10_000);
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (value: unknown) =>
      finish(Value.Check(ContinuationResult, value) ? value : undefined),
    );
    worker.once("error", abort);
    worker.once("exit", () => {
      active = false;
      abort();
    });
    if (signal.aborted) abort();
  });
}
