import { setTimeout as pause } from "node:timers/promises";
import { CodemodeSandbox, type CodemodeRun } from "@earendil-works/pi-codemode";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { digest } from "../checkpoints/checkpoint-files.ts";
import {
  type DetachedRequest,
  type DiscoveryEvidence,
  continuationGrepArgs,
  FindInput,
  ListInput,
  SyntaxInput,
  TaskResult,
} from "./continuation-task.ts";

export const MAX_ASYNC_CALLS = 8;
const StatusArgs = Type.Object({}, { additionalProperties: false });
const ToolName = Type.Union([
  Type.Literal("harmony_status"),
  Type.Literal("harmony_check_patch_syntax"),
  Type.Literal("harmony_find"),
  Type.Literal("harmony_script_list"),
  Type.Literal("harmony_grep"),
]);
export type AsyncToolName = Static<typeof ToolName>;
export type AsyncOperation = { name: "harmony_status" } | DetachedRequest;
export const AsyncProgram = Type.Object(
  {
    kind: Type.Literal("async"),
    code: Type.String({ minLength: 1, maxLength: 32_768 }),
    startedAt: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    seed: Type.Integer({ minimum: 0, maximum: 0xffffffff }),
    outputBytes: Type.Integer({ minimum: 1, maximum: 4000 }),
    findScope: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })),
    tools: Type.Optional(
      Type.Array(ToolName, { minItems: 1, maxItems: 5, uniqueItems: true }),
    ),
  },
  { additionalProperties: false },
);
export type AsyncProgram = Static<typeof AsyncProgram>;

export const AsyncReceipt = TaskResult;
export type AsyncReceipt = Static<typeof AsyncReceipt>;

export interface AsyncJournal {
  fingerprint(value: string): Promise<void>;
  receipts(): Promise<AsyncReceipt[]>;
  claimStep(id: number, operation: string): Promise<boolean>;
  pending(
    id: number,
    operation: string,
  ): Promise<AsyncReceipt | "waiting" | "indeterminate">;
  recordStep(id: number, receipt: AsyncReceipt): Promise<void>;
}

type Dispatch = { kind: "result"; value: string } | { kind: "scheduled" };

type Result =
  | { state: "completed"; output: string }
  | { state: "checkpointed" | "waiting" | "indeterminate"; confirmed: number };

let workerActive = false;

function bounded(value: string, limit: number): string {
  return new TextDecoder().decode(Buffer.from(value).subarray(0, limit), {
    stream: true,
  });
}

export async function advanceAsync(
  program: AsyncProgram,
  journal: AsyncJournal,
  check: () => void,
  signal: AbortSignal,
  call: (
    id: number,
    operation: AsyncOperation,
    identity: string,
    signal: AbortSignal,
  ) => Promise<Dispatch>,
  checkOperation: (name: AsyncToolName) => void,
  authorizeDiscovery: (
    evidence: DiscoveryEvidence,
    signal: AbortSignal,
  ) => Promise<void>,
): Promise<Result> {
  check();
  const transcript = await journal.receipts();
  check();
  const control = new AbortController();
  const active = AbortSignal.any([signal, control.signal]);
  let workerExited: Promise<void> | undefined;
  const sandbox = new CodemodeSandbox({
    onWorkerStarted(exited) {
      workerExited = exited;
    },
    memoryLimitBytes: 64 * 1024 * 1024,
    acquireWorker() {
      if (workerActive)
        throw new Error(
          "Another asynchronous continuation worker is still active.",
        );
      workerActive = true;
      return () => {
        workerActive = false;
      };
    },
  });
  let run: CodemodeRun;
  let fingerprint: string | undefined;
  let waiting: Result | undefined;
  let failure: Error | undefined;
  let confirmed = 0;
  let issued = 0;
  let requested: AsyncOperation | undefined;
  const tooling = program.tools ?? ["harmony_status"];
  let liveCall = false;
  let handling = Promise.resolve();
  const guard = (): void => {
    active.throwIfAborted();
    check();
  };
  const fail = (error: Error): void => {
    failure ??= error;
    control.abort();
  };
  function park(state: "checkpointed" | "waiting" | "indeterminate"): void {
    waiting = { state, confirmed };
    control.abort();
  }
  async function synchronize(seq: number, count: number): Promise<void> {
    if (run.finished) return;
    guard();
    if (
      !fingerprint ||
      seq !== confirmed ||
      count !== issued ||
      issued !== seq + 1
    ) {
      throw new Error(
        "The continuation must await one read-only call at a time.",
      );
    }
    const operation = requested;
    if (!operation) throw new Error("No matching continuation operation.");
    const identity = digest(JSON.stringify(operation));
    await journal.fingerprint(fingerprint);
    guard();
    checkOperation(operation.name);

    let receipt = transcript[seq];
    if (!receipt) {
      if (liveCall) return park("checkpointed");
      if (!(await journal.claimStep(issued, identity))) {
        guard();
        checkOperation(operation.name);
        const pending = await journal.pending(issued, identity);
        guard();
        if (typeof pending === "string") return park(pending);
        receipt = pending;
      } else {
        guard();
        checkOperation(operation.name);
        const answer = await call(issued, operation, identity, active);
        guard();
        if (answer.kind === "scheduled") return park("waiting");
        receipt = {
          operation: identity,
          at: Math.max(
            Date.now(),
            program.startedAt,
            transcript.at(-1)?.at ?? 0,
          ),
          outcome: { ok: true, value: bounded(answer.value, 4000) },
        };
      }
      await journal.recordStep(issued, receipt);
      guard();
      liveCall = true;
    }
    if (receipt.operation !== identity)
      throw new Error("The replayed continuation operation changed.");
    if (operation.name === "harmony_find" && receipt.outcome.ok) {
      if (!receipt.paths || !receipt.base)
        throw new Error(
          "The workspace search receipt is missing its path evidence.",
        );
      await authorizeDiscovery(
        { paths: receipt.paths, bases: [receipt.base], pages: [], greps: [] },
        active,
      );
      guard();
    } else if (operation.name === "harmony_script_list" && receipt.outcome.ok) {
      if (!receipt.page)
        throw new Error(
          "The directory page receipt is missing its entry evidence.",
        );
      await authorizeDiscovery(
        { paths: [], bases: [], pages: [receipt.page], greps: [] },
        active,
      );
      guard();
    } else if (operation.name === "harmony_grep" && receipt.outcome.ok) {
      if (!receipt.grep)
        throw new Error(
          "The resumed excerpts are missing their source evidence.",
        );
      await authorizeDiscovery(
        { paths: [], bases: [], pages: [], greps: [receipt.grep] },
        active,
      );
      guard();
    }
    checkOperation(operation.name);
    confirmed++;
    run.deliver(confirmed, receipt.at, issued, receipt.outcome);
  }

  try {
    run = sandbox.start(program.code, {
      startedAt: program.startedAt,
      seed: program.seed,
      timeoutMs: 15_000,
      signal: active,
      tools: tooling.map((name) => ({ name })),
      onStarted(value) {
        fingerprint = value;
      },
      onCall(request) {
        if (
          request.id !== issued + 1 ||
          request.id > MAX_ASYNC_CALLS ||
          request.target !== "tool" ||
          !tooling.some((name) => name === request.name)
        ) {
          fail(
            new Error(
              "The continuation requested an unsupported tool or exceeded its call budget.",
            ),
          );
          return;
        }
        if (
          request.name === "harmony_status" &&
          Value.Check(StatusArgs, request.args)
        ) {
          requested = { name: "harmony_status" };
        } else if (
          request.name === "harmony_check_patch_syntax" &&
          Value.Check(SyntaxInput, request.args) &&
          Buffer.byteLength(request.args.patchText) <= 16_384
        ) {
          requested = {
            name: "harmony_check_patch_syntax",
            args: { patchText: request.args.patchText },
          };
        } else if (
          request.name === "harmony_find" &&
          typeof request.args === "object" &&
          request.args !== null
        ) {
          const FindArgs = Type.Partial(FindInput, {
            additionalProperties: false,
          });
          if (!Value.Check(FindArgs, request.args) || !request.args.pattern) {
            fail(new Error("Invalid continuation find arguments."));
            return;
          }
          requested = {
            name: "harmony_find",
            args: {
              pattern: request.args.pattern,
              path: request.args.path ?? ".",
              limit: request.args.limit ?? 16,
            },
          };
        } else if (
          request.name === "harmony_script_list" &&
          typeof request.args === "object" &&
          request.args !== null
        ) {
          const ListArgs = Type.Partial(ListInput, {
            additionalProperties: false,
          });
          if (!Value.Check(ListArgs, request.args)) {
            fail(new Error("Invalid continuation directory page arguments."));
            return;
          }
          const { path, after, limit } = request.args;
          requested = {
            name: "harmony_script_list",
            args: {
              path: path ?? ".",
              ...(after === undefined ? {} : { after }),
              limit: limit ?? 16,
            },
          };
        } else if (request.name === "harmony_grep") {
          const args = continuationGrepArgs(request.args);
          if (!args) {
            fail(new Error("Invalid continuation text search arguments."));
            return;
          }
          requested = { name: "harmony_grep", args };
        } else {
          fail(new Error("Invalid continuation arguments."));
          return;
        }
        issued = request.id;
      },
      onIdle(seq, count) {
        handling = handling
          .then(() => synchronize(seq, count))
          .catch((error: unknown) => {
            fail(
              error instanceof Error
                ? error
                : new Error("Could not synchronize the continuation."),
            );
          });
      },
    });
    const result = await run.result;
    await handling;
    if (failure) throw failure;
    signal.throwIfAborted();
    check();
    if (waiting) return waiting;
    if (!result.ok)
      throw new Error(
        "Asynchronous continuation stopped (" + result.error.kind + ").",
      );
    if (
      !fingerprint ||
      !result.during ||
      result.during.seq !== confirmed ||
      result.during.issued !== confirmed ||
      confirmed < transcript.length
    ) {
      throw new Error(
        "The continuation did not finish along its recorded execution path.",
      );
    }
    await journal.fingerprint(fingerprint);
    check();
    const parts = result.output.flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    if (result.value !== undefined)
      parts.push(
        typeof result.value === "string"
          ? result.value
          : JSON.stringify(result.value),
      );
    return {
      state: "completed",
      output: bounded(parts.join("\n"), program.outputBytes),
    };
  } finally {
    await sandbox.close();
    if (workerExited && !signal.aborted)
      await Promise.race([
        workerExited,
        pause(1000, undefined, { ref: false }),
      ]);
  }
}
