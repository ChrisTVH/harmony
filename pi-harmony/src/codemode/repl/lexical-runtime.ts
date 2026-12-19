import { Worker } from "node:worker_threads";
import { Value } from "typebox/value";
import { CellOutput, type Snapshot } from "./lexical-protocol.ts";
import type { ScriptSource } from "../source.ts";

let active = false;

export async function runLexicalCell(
  source: ScriptSource,
  snapshot: Snapshot | undefined,
  signal: AbortSignal,
): Promise<CellOutput> {
  signal.throwIfAborted();
  if (active) throw new Error("Another lexical REPL cell is still running.");
  active = true;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./lexical-worker.ts", import.meta.url), {
      env: {},
      workerData: {
        code: source.code,
        timeoutMs: source.timeoutMs,
        outputBytes: source.outputBytes,
        ...(snapshot ? { snapshot } : {}),
      },
    });
  } catch {
    active = false;
    throw new Error("The lexical REPL worker could not start.");
  }
  const exited = new Promise<void>((resolve) =>
    worker.once("exit", () => {
      active = false;
      resolve();
    }),
  );
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result?: CellOutput): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      void worker.terminate().catch(() => {});
      if (result) void exited.then(() => resolve(result));
      else
        reject(
          new Error(
            "Lexical REPL cell interrupted; its previous checkpoint was not changed.",
          ),
        );
    };
    const abort = (): void => finish();
    const timer = setTimeout(abort, source.timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (result: unknown) =>
      finish(Value.Check(CellOutput, result) ? result : undefined),
    );
    worker.once("error", abort);
    worker.once("exit", abort);
    if (signal.aborted) abort();
  });
}
