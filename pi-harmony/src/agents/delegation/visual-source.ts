import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import { withScriptScope } from "../../codemode/authority.ts";
import { pinBackend } from "../../codemode/native-backend.ts";
import { request } from "../../transport/request.ts";
import { canReviewSecondaryImage } from "../../tui/screens/secondary-image-review.ts";
import { exactSecondaryPngPath } from "./artifact.ts";
import type { Endpoint } from "./config.ts";
import { pinSecondaryPngRecipient } from "./generation.ts";
import { reviewDelegatedPng, type ReviewedPng } from "./visual-review.ts";
import {
  authorizeSecondaryInputs,
  projectResource,
  type ScopedSecondaryAuthority,
} from "./authority.ts";
import { sameWorkspace, type DelegationWorkspace } from "./workspace.ts";

interface VisualAssignment {
  agent: string;
  path: string;
  workspace: DelegationWorkspace;
  policy: ScopedSecondaryAuthority;
}

/** Load only an operator-assigned PNG into the local review. Never contacts a model. */
export function scopedVisualSource(
  owner: object,
  assignment: VisualAssignment,
  currentPath: () => string | undefined,
  currentWorkspace: (signal: AbortSignal) => Promise<DelegationWorkspace>,
  backend = request,
): ((signal: AbortSignal) => Promise<unknown>) | undefined {
  const binary = process.env.HARMONY_BIN;
  const { agent, path, policy } = assignment;
  const workspace = structuredClone(assignment.workspace);
  if (
    process.env.HARMONY_SECONDARY_IMAGE_PREVIEW !== "1" ||
    !exactSecondaryPngPath(path) ||
    currentPath() !== path ||
    !binary ||
    !isAbsolute(binary)
  )
    return;
  const currentBinary = pinBackend(binary, true);
  const resource = projectResource(workspace, path);
  const ancestors = [...resource.matchAll(/\//gu)].map((match) =>
    resource.slice(0, match.index),
  );
  const exact = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (
      process.env.HARMONY_SECONDARY_IMAGE_PREVIEW !== "1" ||
      currentPath() !== path
    ) {
      throw new Error("The secondary PNG assignment changed.");
    }
    currentBinary();
  };
  const verifyWorkspace = async (signal: AbortSignal) => {
    if (!sameWorkspace(workspace, await currentWorkspace(signal)))
      throw new Error("The visual project changed.");
    exact(signal);
  };
  const verify = async (signal: AbortSignal) => {
    exact(signal);
    await verifyWorkspace(signal);
    await policy.verify(signal);
    await authorizeSecondaryInputs(policy, workspace, [path], signal);
    if (
      (await policy.check("view", [...ancestors, resource], signal)) !== "allow"
    ) {
      throw new Error(
        "Secondary PNG preparation requires View on the assigned path.",
      );
    }
    await policy.verify(signal);
    await verifyWorkspace(signal);
  };
  return (signal) =>
    withScriptScope(owner, "secondary-png-review", async () => {
      await verify(signal);
      const reply = await backend(
        "read.delegated_image",
        workspace.cwd,
        signal,
        { params: { path, agent, secondary: policy.limits } },
      );
      await verify(signal);
      return reply;
    });
}

interface VisualReviewAssignment extends VisualAssignment {
  /** Rechecks the live direct assignment, even when a replacement uses the same path. */
  verifyAssignment(signal: AbortSignal): Promise<void>;
  currentPath(): string | undefined;
  currentWorkspace(signal: AbortSignal): Promise<DelegationWorkspace>;
  endpoint: Endpoint;
  currentEndpoint(): Endpoint;
}

type VisualContext = Pick<
  ExtensionContext,
  "hasUI" | "mode" | "ui" | "modelRegistry"
>;

/** Compose the host-only review. Does not register a tool, upload, or persist the preview. */
export async function reviewAssignedSecondaryPng(
  ctx: VisualContext,
  owner: object,
  assignment: VisualReviewAssignment,
  signal: AbortSignal,
  backend = request,
): Promise<Readonly<ReviewedPng> | undefined> {
  signal.throwIfAborted();
  if (!canReviewSecondaryImage(ctx)) return;
  const { path } = assignment;
  const current = async (active: AbortSignal) => {
    await assignment.verifyAssignment(active);
    if (assignment.currentPath() !== path)
      throw new Error("The secondary PNG assignment changed.");
    active.throwIfAborted();
  };
  const recipient = pinSecondaryPngRecipient(
    ctx.modelRegistry,
    assignment.endpoint,
    () => assignment.currentEndpoint(),
  );
  if (!recipient) return;
  const load = scopedVisualSource(
    owner,
    assignment,
    () => assignment.currentPath(),
    async (active) => {
      const workspace = await assignment.currentWorkspace(active);
      await current(active);
      recipient.verify(active);
      return workspace;
    },
    backend,
  );
  if (!load) return;
  return reviewDelegatedPng(ctx, path, path, recipient, signal, current, load);
}
