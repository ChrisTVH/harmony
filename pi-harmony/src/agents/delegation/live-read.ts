import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { reviewChoice } from "../../interaction/review.ts";
import { quotedField } from "../../interaction/quote.ts";
import { HarmonyError, request } from "../../transport/request.ts";
import { exactSecondaryPath } from "./artifact.ts";
import {
  authorizeSecondaryInputs,
  type ScopedSecondaryAuthority,
} from "./authority.ts";
import type { ReviewRead } from "./job.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const Frame = Type.Object(
  {
    path: Type.String(),
    text: Type.String(),
    identity: Type.Tuple([
      Type.String({ pattern: "^[0-9]+$" }),
      Type.String({ pattern: "^[0-9]+$" }),
    ]),
  },
  { additionalProperties: false },
);

const unavailable = (error: unknown): object | undefined => {
  if (!(error instanceof HarmonyError)) return;
  switch (error.code) {
    case "file_not_found":
    case "read_failed":
      return { status: "file_unavailable" };
    case "limit_exceeded":
      return { status: "file_too_large" };
    case "not_regular_file":
    case "unsupported_type":
      return { status: "unsupported_file_type" };
  }
};

type LiveReadScope = {
  agent: string;
  recipient: string;
  paths: readonly string[];
  policy: ScopedSecondaryAuthority;
  workspace: DelegationWorkspace;
};

export type LiveReadReceipts = Map<string, string>;

function fingerprint(frame: Static<typeof Frame>): string {
  return createHash("sha256")
    .update(JSON.stringify([frame.identity, frame.text]))
    .digest("hex");
}

async function liveReadFrame(
  scope: LiveReadScope,
  path: string,
  signal: AbortSignal,
  readBackend: typeof request,
) {
  const result = await readBackend(
    "read.delegated",
    scope.workspace.cwd,
    signal,
    {
      params: {
        path,
        agent: scope.agent,
        bind_identity: true,
        secondary: scope.policy.limits,
      },
    },
  );
  if (
    !Value.Check(Frame, result) ||
    result.path !== path ||
    Buffer.byteLength(result.text) > 4096
  ) {
    throw new Error("The live read did not match its scope.");
  }
  return result;
}

export async function verifyLiveReadReceipts(
  scope: LiveReadScope,
  disclosed: LiveReadReceipts,
  signal: AbortSignal,
  readBackend = request,
): Promise<void> {
  for (const [path, receipt] of disclosed) {
    signal.throwIfAborted();
    if (
      fingerprint(await liveReadFrame(scope, path, signal, readBackend)) !==
      receipt
    ) {
      throw new Error(
        "Secondary live read evidence changed. Approve a new assignment.",
      );
    }
  }
  signal.throwIfAborted();
}

export async function readVerifiedLiveReceipt(
  scope: LiveReadScope,
  disclosed: LiveReadReceipts,
  path: string,
  signal: AbortSignal,
  readBackend = request,
): Promise<string> {
  const receipt = disclosed.get(path);
  if (!receipt || !exactSecondaryPath(path) || !scope.paths.includes(path)) {
    throw new Error("The file was not reviewed in this assignment.");
  }
  await authorizeSecondaryInputs(scope.policy, scope.workspace, [path], signal);
  const frame = await liveReadFrame(scope, path, signal, readBackend);
  if (fingerprint(frame) !== receipt)
    throw new Error("The reviewed file changed.");
  await authorizeSecondaryInputs(scope.policy, scope.workspace, [path], signal);
  signal.throwIfAborted();
  return frame.text;
}

export function reviewedLiveRead(
  ctx: ExtensionContext,
  scope: LiveReadScope,
  verify: () => Promise<void>,
  disclosed: LiveReadReceipts,
  declined: Set<string>,
  readBackend = request,
) {
  const paths = new Set(scope.paths);
  return async (
    path: string,
    signal: AbortSignal,
    review: ReviewRead = (open) => open(signal),
  ): Promise<object> => {
    if (!exactSecondaryPath(path) || !paths.has(path))
      return { status: "not_permitted" };
    if (declined.has(path)) return { status: "not_approved" };
    if (disclosed.has(path)) return { status: "already_shared" };
    const check = async (active = signal) => {
      active.throwIfAborted();
      await verify();
      await authorizeSecondaryInputs(
        scope.policy,
        scope.workspace,
        [path],
        active,
      );
      await verify();
      active.throwIfAborted();
    };
    const read = () => liveReadFrame(scope, path, signal, readBackend);

    await check();
    let candidate: Awaited<ReturnType<typeof read>>;
    try {
      candidate = await read();
    } catch (error) {
      await check();
      const receipt = unavailable(error);
      if (receipt) return receipt;
      throw error;
    }
    await check();
    const accepted = await review((operator) =>
      reviewChoice(
        ctx,
        "Share this project file with the secondary?",
        [
          "Recipient: " + quotedField(scope.recipient),
          "Project: " + quotedField(scope.workspace.root),
          "Path: " + quotedField(path),
          "Exact text (JSON-escaped): " + quotedField(candidate.text),
        ].join("\n"),
        "Share this exact text",
        operator,
        check,
      ),
    );
    await check();
    if (accepted !== "once") {
      declined.add(path);
      return { status: "not_approved" };
    }
    let actual: Awaited<ReturnType<typeof read>>;
    try {
      actual = await read();
    } catch (error) {
      await check();
      if (unavailable(error)) return { status: "file_changed" };
      throw error;
    }
    await check();
    if (
      candidate.text !== actual.text ||
      candidate.identity.some((id, index) => id !== actual.identity[index])
    ) {
      return { status: "file_changed" };
    }
    disclosed.set(path, fingerprint(actual));
    return { kind: "untrusted_file_data", path, text: actual.text };
  };
}
