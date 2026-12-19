import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";

export function webScope(
  ctx: ExtensionToolContext,
  signal: AbortSignal | undefined,
  operation: "fetch" | "search",
) {
  const owner = ctx.sessionManager;
  const session = owner.getSessionId();
  const project = ctx.cwd;
  const branch = owner.getLeafId();
  const initial = ctx.model;
  const model = modelIdentity(initial);
  return () => {
    signal?.throwIfAborted();
    ctx.signal?.throwIfAborted();
    if (
      ctx.sessionManager !== owner ||
      owner.getSessionId() !== session ||
      ctx.cwd !== project ||
      owner.getLeafId() !== branch ||
      (model
        ? !sameDestination(ctx.model, model)
        : initial !== undefined || ctx.model !== undefined)
    ) {
      throw new Error(`The original web ${operation} scope changed.`);
    }
  };
}
