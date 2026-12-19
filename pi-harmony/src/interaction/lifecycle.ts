import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameDestination, modelIdentity } from "./delivery.ts";
export { checkPolicy, policyDecision } from "../permissions/policy.ts";

export interface InteractionContext {
  hasUI: boolean;
  cwd: string;
  ui: Pick<ExtensionContext["ui"], "select"> &
    Partial<Pick<ExtensionContext["ui"], "custom">>;
  mode?: ExtensionContext["mode"];
  sessionManager?: Pick<ExtensionContext["sessionManager"], "getLeafId">;
  signal?: AbortSignal;
  model?: unknown;
  abort?: () => void;
}

const active = new WeakMap<object, AbortController>();
const owner = (ctx: InteractionContext): object => ctx.sessionManager ?? ctx.ui;

export function cancelInteraction(ctx: InteractionContext): void {
  active.get(owner(ctx))?.abort();
}

export function stopTurn(ctx: InteractionContext): void {
  ctx.abort?.();
}

/** One live request per session. Cancellation beats a late or duplicated response. */
export async function interact<T>(
  ctx: InteractionContext,
  signal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (!ctx.hasUI)
    throw new Error("This interaction requires an interactive operator.");
  if (signal?.aborted || ctx.signal?.aborted) return undefined;
  const key = owner(ctx);
  const manager = ctx.sessionManager;
  const leaf = manager?.getLeafId();
  const initial = ctx.model;
  const model = modelIdentity(initial);
  if (initial !== undefined && !model) return undefined;
  if (active.has(key))
    throw new Error(
      "Another operator interaction is already pending in this session.",
    );
  const controller = new AbortController();
  const combined = AbortSignal.any([
    controller.signal,
    ...(signal ? [signal] : []),
    ...(ctx.signal ? [ctx.signal] : []),
  ]);
  active.set(key, controller);
  const { promise: stopped, resolve } = Promise.withResolvers<undefined>();
  const release = (): void => resolve(undefined);
  combined.addEventListener("abort", release, { once: true });
  try {
    if (combined.aborted) return undefined;
    const result = await Promise.race([stopped, run(combined)]);
    if (
      combined.aborted ||
      ctx.sessionManager !== manager ||
      manager?.getLeafId() !== leaf
    )
      return undefined;
    if (model ? !sameDestination(ctx.model, model) : ctx.model !== undefined) {
      stopTurn(ctx);
      throw new Error("The selected model changed; request approval again.");
    }
    return result;
  } finally {
    combined.removeEventListener("abort", release);
    controller.abort();
    active.delete(key);
  }
}
