import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { rulesWithoutSavedGrants } from "../authority.ts";
import type { ContinuationRecords } from "./continuation-records.ts";
import { HEX } from "../repl/lexical-protocol.ts";
import { JOB_ID_PATTERN } from "../jobs/recovery.ts";

export const SyntaxInput = Type.Object(
  { patchText: Type.String({ minLength: 1, maxLength: 16_384 }) },
  { additionalProperties: false },
);
export const FindInput = Type.Object(
  {
    pattern: Type.String({ minLength: 1, maxLength: 1024 }),
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    limit: Type.Integer({ minimum: 1, maximum: 16 }),
  },
  { additionalProperties: false },
);
const PatchRequest = Type.Object(
  { name: Type.Literal("harmony_check_patch_syntax"), args: SyntaxInput },
  { additionalProperties: false },
);
const FindRequest = Type.Object(
  { name: Type.Literal("harmony_find"), args: FindInput },
  { additionalProperties: false },
);
export const ListInput = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 1024 }),
    after: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    limit: Type.Integer({ minimum: 1, maximum: 16 }),
  },
  { additionalProperties: false },
);
const ListRequest = Type.Object(
  { name: Type.Literal("harmony_script_list"), args: ListInput },
  { additionalProperties: false },
);
const GrepFields = {
  pattern: Type.String({ minLength: 1, maxLength: 1024 }),
  path: Type.String({ minLength: 1, maxLength: 4096 }),
  include: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  literal: Type.Optional(Type.Boolean()),
  ignore_case: Type.Optional(Type.Boolean()),
  context: Type.Integer({ minimum: 0, maximum: 1 }),
  limit: Type.Integer({ minimum: 1, maximum: 8 }),
};
const GrepInput = Type.Object(GrepFields, { additionalProperties: false });
const GrepOptions = Type.Partial(
  Type.Object({ ...GrepFields, hidden: Type.Literal(false) }),
  { additionalProperties: false },
);
export function continuationGrepArgs(
  input: unknown,
): Static<typeof GrepInput> | undefined {
  if (!Value.Check(GrepOptions, input) || !input.pattern) return;
  const { pattern, path, include, literal, ignore_case, context, limit } =
    input;
  return {
    pattern,
    path: path ?? ".",
    ...(include === undefined ? {} : { include }),
    ...(literal === undefined ? {} : { literal }),
    ...(ignore_case === undefined ? {} : { ignore_case }),
    context: context ?? 0,
    limit: limit ?? 8,
  };
}
const GrepRequest = Type.Object(
  { name: Type.Literal("harmony_grep"), args: GrepInput },
  { additionalProperties: false },
);
const GrepSource = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    revision: Type.String({
      minLength: 1,
      maxLength: 192,
      pattern: "^[-0-9:]+(?![\\s\\S])",
    }),
  },
  { additionalProperties: false },
);
export const GrepEvidence = Type.Object(
  {
    base: Type.String({ minLength: 1, maxLength: 4096 }),
    sources: Type.Array(GrepSource, { maxItems: 8 }),
  },
  { additionalProperties: false },
);
export type GrepEvidence = Static<typeof GrepEvidence>;
export const ListEvidence = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 1024 }),
    names: Type.Array(Type.String({ minLength: 1, maxLength: 255 }), {
      maxItems: 16,
    }),
  },
  { additionalProperties: false },
);
export type ListEvidence = Static<typeof ListEvidence>;
export interface DiscoveryEvidence {
  paths: readonly string[];
  bases: readonly string[];
  pages: readonly ListEvidence[];
  greps: readonly GrepEvidence[];
}
export const DetachedRequest = Type.Union([
  PatchRequest,
  FindRequest,
  ListRequest,
  GrepRequest,
]);
export type DetachedRequest = Static<typeof DetachedRequest>;
export const FindWorkspace = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 4096 }),
    home: Type.String({ minLength: 1, maxLength: 4096 }),
    dev: Type.String({ pattern: "^[0-9]+$" }),
    ino: Type.String({ pattern: "^[0-9]+$" }),
    cwd: Type.String({ minLength: 1, maxLength: 4096 }),
    cwd_dev: Type.String({ pattern: "^[0-9]+$" }),
    cwd_ino: Type.String({ pattern: "^[0-9]+$" }),
  },
  { additionalProperties: false },
);
export type FindWorkspace = Static<typeof FindWorkspace>;
export const TaskInput = Type.Object(
  {
    scope: Type.String({ pattern: HEX }),
    job: Type.String({ pattern: JOB_ID_PATTERN }),
    step: Type.Integer({ minimum: 1, maximum: 8 }),
  },
  { additionalProperties: false },
);
export type TaskInput = Static<typeof TaskInput>;
export const TaskSpec = Type.Object(
  {
    cwd: Type.String({ minLength: 1, maxLength: 4096 }),
    dev: Type.String({ pattern: "^[0-9]+$" }),
    ino: Type.String({ pattern: "^[0-9]+$" }),
    expires: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    request: Type.Union([SyntaxInput, FindRequest, ListRequest, GrepRequest]),
    operation: Type.String({ pattern: HEX }),
    workspace: Type.Optional(FindWorkspace),
  },
  { additionalProperties: false },
);
export type TaskSpec = Static<typeof TaskSpec>;
export const TaskResult = Type.Object(
  {
    operation: Type.String({ pattern: HEX }),
    at: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    base: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    page: Type.Optional(ListEvidence),
    grep: Type.Optional(GrepEvidence),
    paths: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
        maxItems: 16,
      }),
    ),
    outcome: Type.Union([
      Type.Object(
        { ok: Type.Literal(true), value: Type.String({ maxLength: 4000 }) },
        { additionalProperties: false },
      ),
      Type.Object(
        { ok: Type.Literal(false), message: Type.String({ maxLength: 4000 }) },
        { additionalProperties: false },
      ),
    ]),
  },
  { additionalProperties: false },
);

interface Scheduler {
  request: DetachedRequest;
  start(): Promise<void>;
}
const scheduling = new AsyncLocalStorage<Scheduler>();
export function withDetachedScheduler<T>(
  scheduler: Scheduler,
  run: () => T,
): T {
  return scheduling.run(scheduler, run);
}

export function schedulingDetached(): boolean {
  return scheduling.getStore() !== undefined;
}

export async function scheduleNested(
  request: DetachedRequest,
): Promise<boolean> {
  const active = scheduling.getStore();
  if (!active) return false;
  if (JSON.stringify(active.request) !== JSON.stringify(request))
    throw new Error("The approved read-only request changed.");
  await active.start();
  return true;
}

export async function launchContinuationTask(
  dir: FileHandle,
  store: ContinuationRecords,
  input: TaskInput,
  spec: TaskSpec,
  check: () => void,
): Promise<void> {
  check();
  if (!Value.Check(TaskInput, input) || !Value.Check(TaskSpec, spec))
    throw new Error("Invalid detached read-only request.");
  if (!process.versions.bun)
    throw new Error("Detached tasks require the Harmony Bun runtime.");
  const rules = rulesWithoutSavedGrants(process.env.HARMONY_PERMISSION_RULES);
  const binary = process.env.HARMONY_BIN;
  if (!binary || !isAbsolute(binary))
    throw new Error("Detached tasks require an absolute HARMONY_BIN.");
  if (!(await store.write("task-" + input.step, spec)))
    throw new Error("This detached read-only request already exists.");
  check();
  const worker = fileURLToPath(
    new URL("./continuation-worker-task.ts", import.meta.url),
  );
  const child = spawn(
    process.execPath,
    ["--config=/dev/null", "--no-env-file", "--no-install", worker],
    {
      detached: true,
      cwd: "/",
      stdio: ["ignore", "ignore", "ignore", dir.fd],
      env: {
        HARMONY_BIN: binary,
        HARMONY_PERMISSION_RULES: rules,
        HARMONY_CONTINUATION_TASK: JSON.stringify(input),
      },
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.on("error", reject);
    });
  } finally {
    child.unref();
  }
}
