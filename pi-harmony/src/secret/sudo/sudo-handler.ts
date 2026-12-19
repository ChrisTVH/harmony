import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";
import { interact } from "../../interaction/lifecycle.ts";
import type { SecretApprovals } from "../approvals.ts";
import { result, type SecretResult } from "../outcome.ts";
import type { SecretInput } from "../contract.ts";
import { localSudoEnabled, useLocalSudo } from "./local-sudo.ts";

export async function handleSudo(
  ctx: ExtensionContext,
  params: SecretInput,
  signal: AbortSignal | undefined,
  declined: WeakSet<object>,
  approvals: SecretApprovals,
): Promise<SecretResult> {
  const manager = ctx.sessionManager;
  if (
    !localSudoEnabled() ||
    params.apiTarget ||
    params.apiBody ||
    params.batch ||
    params.destination ||
    params.commands ||
    params.command ||
    params.path
  ) {
    return {
      content: [
        {
          type: "text",
          text: "Local sudo diagnostics are unavailable or the call supplied unexpected arguments.",
        },
      ],
      details: { status: "unavailable" },
    };
  }
  if (declined.has(manager)) return result({ status: "retry-blocked" });
  const leaf = manager.getLeafId();
  const model = modelIdentity(ctx.model);
  if (!model) return result({ status: "rejected" });
  const current = (): boolean =>
    ctx.sessionManager === manager &&
    manager.getLeafId() === leaf &&
    sameDestination(ctx.model, model);
  try {
    const reply = await interact(ctx, signal, (active) =>
      useLocalSudo(ctx, active, current, approvals),
    );
    if (!reply || reply.status === "declined" || reply.status === "cancelled")
      declined.add(manager);
    return {
      content: [
        {
          type: "text",
          text:
            reply?.text ??
            "Local sudo interrupted. Do not retry automatically.",
        },
      ],
      details: { status: reply?.status ?? "cancelled" },
    };
  } catch {
    return {
      content: [
        {
          type: "text",
          text: "No verified local sudo result. Do not retry automatically.",
        },
      ],
      details: { status: "unavailable" },
    };
  }
}
