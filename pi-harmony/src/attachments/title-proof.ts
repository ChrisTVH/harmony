import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  physicalDestination,
  sameDestination,
  type Destination,
} from "../interaction/delivery.ts";

type Manager = ExtensionContext["sessionManager"];
type Proof = {
  session: string;
  leaf: string | null;
  destination: Destination;
  original: string;
  resolved?: { submitted: string; prose: string | undefined };
};
const staged = new WeakMap<Manager, Proof>();

/** Open the slot only for an already-eligible interactive title input. */
export function armAttachmentTitle(
  ctx: ExtensionContext,
  original: string,
): void {
  const manager = ctx.sessionManager;
  const destination = physicalDestination(ctx.model);
  if (!destination) return;
  staged.set(manager, {
    session: manager.getSessionId(),
    leaf: manager.getLeafId(),
    destination,
    original,
  });
}

/** Called only by the live editor's attachment adapter upon a successful bind.
 * The separate title request never uses the transformed prompt or file contents. */
export function stageAttachmentTitle(
  ctx: ExtensionContext,
  original: string,
  submitted: string,
  prose: string | undefined,
): void {
  const manager = ctx.sessionManager;
  const proof = staged.get(manager);
  if (
    proof &&
    proof.original === original &&
    proof.session === manager.getSessionId() &&
    proof.leaf === manager.getLeafId() &&
    sameDestination(ctx.model, proof.destination) &&
    !proof.resolved
  ) {
    proof.resolved = { submitted, prose };
  }
}

export function clearAttachmentTitle(ctx: ExtensionContext): void {
  staged.delete(ctx.sessionManager);
}

export function takeAttachmentTitle(
  ctx: ExtensionContext,
  original: string,
  submitted: string,
): { prose: string | undefined } | undefined | null {
  const manager = ctx.sessionManager;
  const proof = staged.get(manager);
  staged.delete(manager);
  if (!proof?.resolved) return;
  if (
    proof.session === manager.getSessionId() &&
    proof.leaf === manager.getLeafId() &&
    proof.original === original &&
    proof.resolved.submitted === submitted &&
    sameDestination(ctx.model, proof.destination)
  ) {
    return { prose: proof.resolved.prose };
  }
  return null;
}
