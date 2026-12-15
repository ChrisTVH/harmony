import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { modelIdentity } from "../interaction/delivery.ts";
import { reviewSecretApproval } from "./review.ts";
import type { FormField } from "./form-frame.ts";

const RuleBarriers = Type.Object({
	force_ask: Type.Optional(Type.Array(Type.Unknown())),
	no_save: Type.Optional(Type.Array(Type.Unknown())),
});

export function permitsSessionApproval(rules: string | undefined): boolean {
	if (!rules) return false;
	try {
		const value: unknown = JSON.parse(rules);
		return Value.Check(RuleBarriers, value) && !value.force_ask?.length && !value.no_save?.length;
	} catch { return false; }
}

type Scope = readonly unknown[];
type ApprovalContext = Pick<ExtensionContext, "sessionManager" | "cwd" | "model">;

export class SecretApprovals {
	private readonly sessions = new WeakMap<object, Set<string>>();

	private key(ctx: ApprovalContext, scope: Scope): string | undefined {
		const rules = process.env.HARMONY_PERMISSION_RULES;
		const model = modelIdentity(ctx.model);
		if (!model || !permitsSessionApproval(rules)) return;
		return createHash("sha256").update(JSON.stringify([
			ctx.cwd, model, rules, process.env.HARMONY_BIN, process.env.HARMONY_SECRET_BROKER_SHA256, scope,
		])).digest("hex");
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
		return key !== undefined && Boolean(this.sessions.get(ctx.sessionManager)?.has(key));
	}

	remember(ctx: ApprovalContext, scope: Scope): void {
		const key = this.key(ctx, scope);
		if (!key) return;
		const records = this.sessions.get(ctx.sessionManager) ?? new Set<string>();
		if (records.size >= 64 && !records.has(key)) {
			const first = records.values().next().value;
			if (first !== undefined) records.delete(first);
		}
		records.add(key);
		this.sessions.set(ctx.sessionManager, records);
	}

	clear(owner: object): boolean {
		return this.sessions.delete(owner);
	}
}

export async function reviewScopedSecret(ctx: ExtensionContext, title: string, message: string | readonly FormField[],
	signal: AbortSignal, approvals: SecretApprovals, scope: Scope, forceReview = false): Promise<boolean> {
	if (signal.aborted) return false;
	if (!forceReview && approvals.has(ctx, scope)) return true;
	const unchanged = approvals.fence(ctx, scope);
	const result = await reviewSecretApproval(ctx, title, message, signal, !forceReview && unchanged());
	if (result === "session" && !signal.aborted && unchanged()) approvals.remember(ctx, scope);
	return result !== "cancel" && !signal.aborted;
}
