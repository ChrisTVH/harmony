import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";
import {
  checkPolicy,
  interact,
  stopTurn,
} from "../../interaction/lifecycle.ts";
import { result, type SecretResult } from "../outcome.ts";
import { randomUUID } from "node:crypto";
import { PROBE_DESTINATION, type SecretInput } from "../contract.ts";
import { brokerTarget } from "../broker.ts";
import { enterProbe } from "../dialog.ts";
import { deliverProbe } from "./probe.ts";

export async function handleProbe(
  ctx: ExtensionContext,
  params: SecretInput,
  signal: AbortSignal | undefined,
  declined: WeakSet<object>,
): Promise<SecretResult> {
  const manager = ctx.sessionManager;
  if (
    params.path ||
    params.command ||
    params.apiBody ||
    params.apiTarget ||
    params.batch ||
    params.destination ||
    params.commands ||
    process.env.HARMONY_SECRET_PROBE !== "1"
  )
    return result({ status: "rejected" });
  if (declined.has(manager)) return result({ status: "retry-blocked" });
  const leaf = manager.getLeafId();
  const model = modelIdentity(ctx.model);
  if (!model) return result({ status: "rejected" });
  const current = (): boolean =>
    process.env.HARMONY_SECRET_PROBE === "1" &&
    ctx.sessionManager === manager &&
    manager.getLeafId() === leaf &&
    sameDestination(ctx.model, model);
  try {
    const outcome = await interact(ctx, signal, async (active) => {
      if (
        (await checkPolicy(
          ctx,
          "secret.probe",
          [PROBE_DESTINATION],
          active,
        )) === "deny" ||
        !current()
      )
        return "rejected";
      const target = brokerTarget();
      const bytes = await enterProbe(ctx, active);
      if (!bytes) return active.aborted ? "cancelled" : "declined";
      try {
        if (active.aborted || !current()) return "cancelled";
        if (
          (await checkPolicy(
            ctx,
            "secret.probe",
            [PROBE_DESTINATION],
            active,
          )) === "deny"
        )
          return "rejected";
        if (active.aborted || !current()) return "cancelled";
        return (await deliverProbe(target, bytes, active))
          ? "verified"
          : "rejected";
      } finally {
        bytes.fill(0);
      }
    });
    if (outcome === "declined") declined.add(manager);
    if (!outcome || outcome === "cancelled") {
      stopTurn(ctx);
      return result({ status: "cancelled" });
    }
    return result(
      outcome === "verified"
        ? { status: "verified", receipt: randomUUID() }
        : { status: outcome },
    );
  } catch {
    return result({ status: "rejected" });
  }
}
