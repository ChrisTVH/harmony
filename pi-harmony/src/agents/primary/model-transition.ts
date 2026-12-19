import type {
  ExtensionAPI,
  ExtensionContext,
  ModelSelectEvent,
} from "@earendil-works/pi-coding-agent";
import {
  physicalDestination,
  sameDestination,
  type Destination,
} from "../../interaction/delivery.ts";

interface Transition {
  sessionId: string;
  from: Destination;
  to: Destination;
}

const transitions = new WeakMap<
  ExtensionContext["sessionManager"],
  Transition
>();

export async function setTemporaryModel(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: NonNullable<ExtensionContext["model"]>,
): Promise<boolean> {
  const from = physicalDestination(ctx.model);
  const to = physicalDestination(model);
  if (!from || !to) return pi.setModel(model);
  const manager = ctx.sessionManager;
  if (transitions.has(manager)) return false;
  transitions.set(manager, { sessionId: manager.getSessionId(), from, to });
  try {
    return await pi.setModel(model);
  } finally {
    transitions.delete(manager);
  }
}

export function isTemporaryModelChange(
  event: ModelSelectEvent,
  ctx: ExtensionContext,
): boolean {
  const transition = transitions.get(ctx.sessionManager);
  return (
    event.source === "set" &&
    transition !== undefined &&
    transition.sessionId === ctx.sessionManager.getSessionId() &&
    sameDestination(event.previousModel, transition.from) &&
    sameDestination(event.model, transition.to)
  );
}
