import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { approvalPreferences } from "../preferences/operator.ts";
import { modelIdentity } from "../interaction/delivery.ts";
import { reviewSecretApproval } from "./review.ts";
import type { FormField } from "../tui/components/form-frame.ts";

const RuleBarriers = Type.Object({
  force_ask: Type.Optional(Type.Array(Type.Unknown())),
  no_save: Type.Optional(Type.Array(Type.Unknown())),
});

export function permitsSessionApproval(rules: string | undefined): boolean {
  if (!rules) return false;
  try {
    const value: unknown = JSON.parse(rules);
    return (
      Value.Check(RuleBarriers, value) &&
      !value.force_ask?.length &&
      !value.no_save?.length
    );
  } catch {
    return false;
  }
}

type Scope = readonly unknown[];
type ApprovalContext = Pick<
  ExtensionContext,
  "sessionManager" | "cwd" | "model"
>;
type HighRisk = ReturnType<typeof approvalPreferences>["high_risk"];
type RememberKind =
  | "remember_http_approvals"
  | "remember_ssh_approvals"
  | "remember_sudo_approvals";

function rememberKind(scope: Scope): RememberKind | undefined {
  switch (scope[0]) {
    case "api":
      return "remember_http_approvals";
    case "ssh-auth":
    case "ssh-operation":
      return "remember_ssh_approvals";
    case "sudo":
      return "remember_sudo_approvals";
    default:
      return undefined;
  }
}

export class SecretApprovals {
  private readonly sessions = new WeakMap<object, Map<string, RememberKind>>();

  private key(ctx: ApprovalContext, scope: Scope): string | undefined {
    const kind = rememberKind(scope);
    if (!kind || !approvalPreferences(ctx).high_risk[kind]) return;
    const rules = process.env.HARMONY_PERMISSION_RULES;
    const model = modelIdentity(ctx.model);
    if (!model || !permitsSessionApproval(rules)) return;
    return createHash("sha256")
      .update(
        JSON.stringify([
          ctx.cwd,
          model,
          rules,
          process.env.HARMONY_BIN,
          process.env.HARMONY_SECRET_BROKER_SHA256,
          scope,
        ]),
      )
      .digest("hex");
  }

  fence(ctx: ApprovalContext, scope: Scope): () => boolean {
    const initial = this.key(ctx, scope);
    return () => initial !== undefined && this.key(ctx, scope) === initial;
  }

  available(ctx: ApprovalContext, scope: Scope): boolean {
    return this.key(ctx, scope) !== undefined;
  }

  has(ctx: ApprovalContext, scope: Scope): boolean {
    const key = this.key(ctx, scope);
    return (
      key !== undefined &&
      Boolean(this.sessions.get(ctx.sessionManager)?.has(key))
    );
  }

  remember(ctx: ApprovalContext, scope: Scope): void {
    const key = this.key(ctx, scope);
    const kind = rememberKind(scope);
    if (!key || !kind) return;
    const records =
      this.sessions.get(ctx.sessionManager) ?? new Map<string, RememberKind>();
    if (records.size >= 64 && !records.has(key)) {
      const first = records.keys().next().value;
      if (first !== undefined) records.delete(first);
    }
    records.set(key, kind);
    this.sessions.set(ctx.sessionManager, records);
  }

  revokeDisabled(owner: object, settings: HighRisk): void {
    const records = this.sessions.get(owner);
    if (!records) return;
    for (const [key, kind] of records) if (!settings[kind]) records.delete(key);
  }

  clear(owner: object): boolean {
    return this.sessions.delete(owner);
  }
}

export async function reviewScopedSecret(
  ctx: ExtensionContext,
  title: string,
  message: string | readonly FormField[],
  signal: AbortSignal,
  approvals: SecretApprovals,
  scope: Scope,
  forceReview = false,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (!forceReview && approvals.has(ctx, scope)) return true;
  const unchanged = approvals.fence(ctx, scope);
  const result = await reviewSecretApproval(
    ctx,
    title,
    message,
    signal,
    !forceReview && unchanged(),
  );
  if (result === "session" && !signal.aborted && unchanged())
    approvals.remember(ctx, scope);
  return result !== "cancel" && !signal.aborted;
}
