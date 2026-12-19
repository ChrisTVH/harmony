import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDenials } from "../agents/definitions/permission-fields.ts";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";

export type Family = "notepad" | "todo" | "plan" | "search";
type PrivateTool = Family | "cleanup" | "evidence" | "overview";
export interface Call {
  action: string;
  [name: string]: unknown;
}
export interface DelegatedKnowledge {
  agent: string;
  limits: { profile?: string; deny: AgentDenials };
  ancestor?: { profile?: string; deny: AgentDenials };
  branch_role?: "child" | "secondary";
  read: readonly string[];
  write: readonly string[];
  revisions?: readonly { resource: string; revision: string }[];
}
export interface Launch {
  binary: string;
  home: string;
  root: string;
  rules: string;
  actor?: string;
  startupArchive?: boolean;
  delegation?: DelegatedKnowledge;
}
const LIMIT = 1_250_000;
const MUTATION_TIMEOUT_MS = 15_000;

type Writer = ReturnType<typeof spawn>;

// A writer may have committed even when Pi can no longer wait for its
// receipt. Relinquish the process and pipes, not the database transaction.
function detachWriter(child: Writer): void {
  child.unref();
  // Keep the pipes open to avoid cutting off a queued request or making
  // a later receipt raise SIGPIPE. They no longer hold Pi open.
  for (const stream of [child.stdout, child.stdin]) {
    (stream as typeof stream & { unref?: () => void })?.unref?.();
  }
  child.stdout?.resume();
}

async function mutationReceipt<T>(
  child: Writer,
  receipt: Promise<T>,
  message: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abandoned = Promise.withResolvers<never>();
  const abandon = () => {
    abandoned.reject(new MutationOutcomeUnknown(message));
    detachWriter(child);
  };
  try {
    signal?.addEventListener("abort", abandon, { once: true });
    timer = setTimeout(abandon, timeoutMs);
    if (signal?.aborted) abandon();
    return await Promise.race([receipt, abandoned.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abandon);
  }
}
const Failure = Type.Object({
  code: Type.String(),
  message: Type.String(),
  data: Type.Optional(Type.Unknown()),
});

function launchEnvironment(launch: Launch, scope: DelegationWorkspace) {
  return {
    HOME: launch.home,
    PATH: "/usr/bin:/bin",
    HARMONY_READ_ROOT: launch.root,
    HARMONY_KNOWLEDGE_SCOPE: JSON.stringify(scope),
    HARMONY_PERMISSION_RULES: launch.rules,
    HARMONY_PRIMARY_AGENT: launch.actor,
    HARMONY_KNOWLEDGE_STARTUP_ARCHIVE: launch.startupArchive ? "1" : undefined,
    HARMONY_KNOWLEDGE_DELEGATION: launch.delegation
      ? JSON.stringify(launch.delegation)
      : undefined,
  };
}

function decodeReply(line: string): unknown {
  const reply: unknown = JSON.parse(line);
  if (
    !reply ||
    typeof reply !== "object" ||
    Array.isArray(reply) ||
    Object.keys(reply).length !== 1
  ) {
    throw new Error("Invalid Knowledge reply.");
  }
  if (
    "ok" in reply &&
    reply.ok &&
    typeof reply.ok === "object" &&
    !Array.isArray(reply.ok)
  )
    return reply.ok;
  if ("error" in reply && Value.Check(Failure, reply.error)) {
    throw new HarmonyError("knowledge", reply.error.code, reply.error.message);
  }
  throw new Error("Invalid Knowledge reply.");
}

const StagedMaintenance = Type.Object(
  {
    preview: Type.Unknown(),
    challenge: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
  },
  { additionalProperties: false },
);

/** Keep one child and its confirmation channel private to the operator UI. */
export async function reviewedMaintenanceRequest(
  launch: Launch,
  scope: DelegationWorkspace,
  params: Call,
  signal: AbortSignal | undefined,
  confirm: (preview: unknown) => Promise<boolean>,
  timeoutMs = MUTATION_TIMEOUT_MS,
): Promise<unknown> {
  signal?.throwIfAborted();
  const request = JSON.stringify(params) + "\n";
  if (Buffer.byteLength(request) > 4096)
    throw new Error("Knowledge maintenance request is too large.");
  const child = spawn(launch.binary, ["--operator-knowledge-maintenance"], {
    cwd: scope.cwd,
    env: launchEnvironment(launch, scope),
    stdio: ["pipe", "pipe", "ignore"],
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  const closed = new Promise<number | null>((resolve) =>
    child.once("close", resolve),
  );
  let bytes = 0,
    sent = false;
  const overflow = new AbortController();
  const cancel = () => {
    if (!sent) child.kill("SIGKILL");
  };
  const limit = (chunk: Buffer): void => {
    bytes += chunk.length;
    if (bytes <= LIMIT) return;
    child.stdout.off("data", limit);
    lines.close();
    overflow.abort();
    if (!sent) cancel();
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // Account for a chunk before readline can retain it as an incomplete line.
  child.stdout.prependListener("data", limit);
  const cursor = lines[Symbol.asyncIterator]();
  const timeout = setTimeout(cancel, 5000);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    child.stdin.write(request);
    const first = await cursor.next();
    clearTimeout(timeout);
    if (first.done || bytes > LIMIT)
      throw new Error("Knowledge maintenance could not be prepared.");
    const review = decodeReply(first.value);
    if (!Value.Check(StagedMaintenance, review))
      throw new Error("Invalid Knowledge maintenance review.");
    if (!(await confirm(review.preview))) return undefined;
    if (bytes > LIMIT)
      throw new Error("Knowledge maintenance could not be prepared.");
    signal?.throwIfAborted();
    sent = true;
    child.stdin.end(JSON.stringify({ confirm: review.challenge }) + "\n");
    const unknown = "Check the original project before retrying maintenance.";
    return await mutationReceipt(
      child,
      (async () => {
        const final = await cursor.next();
        if (
          final.done ||
          bytes > LIMIT ||
          (await closed) !== 0 ||
          bytes > LIMIT
        )
          throw new MutationOutcomeUnknown(unknown);
        try {
          return decodeReply(final.value);
        } catch (error) {
          if (error instanceof HarmonyError) throw error;
          throw new MutationOutcomeUnknown(unknown);
        }
      })(),
      unknown,
      timeoutMs,
      AbortSignal.any([overflow.signal, ...(signal ? [signal] : [])]),
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
    child.stdin.end();
    child.stdout.off("data", limit);
    lines.close();
    if (!sent) child.kill("SIGKILL");
    else child.stdout.resume();
  }
}

export function projectRequest(
  launch: Launch,
  scope: DelegationWorkspace,
  tool: PrivateTool,
  params: Call,
  signal?: AbortSignal,
  approval?: string,
  timeoutMs = MUTATION_TIMEOUT_MS,
): Promise<unknown> {
  signal?.throwIfAborted();
  const mutation = [
    "create",
    "edit",
    "revise",
    "approve",
    "apply",
    "apply_archive_note",
    "apply_retire",
    "startup_archive",
    "restore",
    "close",
    "reject",
    "supersede",
  ].includes(params.action);
  const payload = JSON.stringify({ tool, params });
  if (Buffer.byteLength(payload) > LIMIT)
    throw new Error("Project Knowledge request exceeds its local size limit.");
  // Revoked grants prevent dispatch; afterward they prevent using the
  // receipt. They cannot safely roll back a database write already sent.
  const active = mutation
    ? undefined
    : AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
  const child = spawn(launch.binary, ["--operator-knowledge"], {
    cwd: scope.cwd,
    env: {
      ...launchEnvironment(launch, scope),
      HARMONY_KNOWLEDGE_APPROVAL: approval,
    },
    stdio: ["pipe", "pipe", "ignore"],
    ...(active && { signal: active, killSignal: "SIGKILL" as const }),
  });
  const unknown =
    "Knowledge write outcome is unknown. Open the record before retrying.";
  const receipt = new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const fail = () =>
      reject(
        mutation
          ? new MutationOutcomeUnknown(unknown)
          : new Error("Project Knowledge could not be read."),
      );
    child.once("error", fail);
    child.stdin.once("error", () => {});
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= LIMIT) chunks.push(chunk);
      else if (!mutation) child.kill("SIGKILL");
    });
    child.once("close", (code) => {
      if (code !== 0 || bytes > LIMIT) return fail();
      try {
        const reply: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks),
          ),
        );
        if (
          !reply ||
          typeof reply !== "object" ||
          Array.isArray(reply) ||
          Object.keys(reply).length !== 1
        )
          return fail();
        if (
          "ok" in reply &&
          reply.ok &&
          typeof reply.ok === "object" &&
          !Array.isArray(reply.ok)
        )
          return resolve(reply.ok);
        if ("error" in reply && Value.Check(Failure, reply.error)) {
          return reject(
            new HarmonyError(
              "knowledge",
              reply.error.code,
              reply.error.message,
            ),
          );
        }
        return fail();
      } catch {
        return fail();
      }
    });
  });
  child.stdin.end(payload);
  return mutation
    ? mutationReceipt(child, receipt, unknown, timeoutMs, signal)
    : receipt;
}
