import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { request, requestSecretAuthority } from "../transport/request.ts";
import { permissive } from "../preferences/operator.ts";
import { parsePolicyDecision, type PolicyDecision } from "./schema.ts";

export type Action =
  | "mcp.call"
  | "secret.probe"
  | "secret.sudo"
  | "secret.api"
  | "secret.ssh"
  | "secret.ssh.command"
  | "skill"
  | "external_directory"
  | "subagent"
  | "delegate"
  | "delegate.propose"
  | "delegate.review"
  | "delegate.check"
  | "question"
  | "patch.syntax"
  | "patch.apply"
  | "terminal.exec"
  | "terminal.input"
  | "web.fetch"
  | "web.search"
  | "plan.read"
  | "plan.write"
  | "knowledge.approve";
export type Effect = PolicyDecision["effect"];

export async function policyDecision(
  ctx: Pick<ExtensionContext, "cwd">,
  action: Action,
  resources: readonly string[],
  signal?: AbortSignal,
): Promise<PolicyDecision> {
  signal?.throwIfAborted();
  if (process.env.HARMONY_PERMISSION_RULES === undefined)
    return {
      effect:
        action === "question" ||
        action === "plan.read" ||
        action === "plan.write"
          ? "allow"
          : "ask",
    };
  const params = { action, resources };
  const result = parsePolicyDecision(
    action.startsWith("secret.")
      ? await requestSecretAuthority(
          "permissions.check",
          ctx.cwd,
          signal,
          params,
        )
      : await request("permissions.check", ctx.cwd, signal, { params }),
  );
  if (
    result.effect === "ask" &&
    result.standing &&
    (action !== "question" ||
      resources.length !== 1 ||
      resources[0] !== "operator")
  ) {
    throw new Error("Unexpected Harmony standing permission scope.");
  }
  if (
    result.effect !== "deny" &&
    result.fresh_review !== undefined &&
    ![
      "secret.ssh.command",
      "secret.ssh",
      "secret.api",
      "web.fetch",
      "web.search",
      "terminal.input",
    ].includes(action)
  ) {
    throw new Error("Unexpected Harmony fresh review scope.");
  }
  return result;
}

/** An operator setting replaces optional review, never managed restrictions. */
export async function automaticReview(
  ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
  action:
    "web.fetch" | "web.search" | "secret.api" | "secret.ssh" | "terminal.input",
  resources: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const tool = action.startsWith("web.")
    ? "web"
    : action === "terminal.input"
      ? "terminal"
      : "secret";
  if (!permissive(ctx, tool)) return false;
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const decision: PolicyDecision =
    rules === undefined &&
    (action === "web.fetch" ||
      action === "web.search" ||
      action === "terminal.input")
      ? { effect: "allow", fresh_review: false }
      : await policyDecision(ctx, action, resources, signal);
  signal?.throwIfAborted();
  return (
    process.env.HARMONY_PERMISSION_RULES === rules &&
    permissive(ctx, tool) &&
    decision.effect !== "deny" &&
    decision.fresh_review === false
  );
}

export async function checkPolicy(
  ctx: Pick<ExtensionContext, "cwd">,
  action: Action,
  resources: readonly string[],
  signal?: AbortSignal,
): Promise<Effect> {
  return (await policyDecision(ctx, action, resources, signal)).effect;
}
