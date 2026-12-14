import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { request } from "../transport/request.ts";
import { parsePolicyDecision, type PolicyDecision } from "./schema.ts";

export type Action = "skill" | "external_directory" | "subagent" | "delegate" | "delegate.propose" | "delegate.review" | "delegate.check" | "question" | "patch.syntax" | "patch.apply" | "terminal.exec" | "terminal.input" | "web.fetch" | "web.search" | "plan.read" | "plan.write";
export type Effect = PolicyDecision["effect"];

export async function policyDecision(ctx: Pick<ExtensionContext, "cwd">, action: Action, resources: readonly string[],
	signal?: AbortSignal): Promise<PolicyDecision> {
	signal?.throwIfAborted();
	if (process.env.HARMONY_PERMISSION_RULES === undefined) return { effect: action === "question" || action === "plan.read" || action === "plan.write" ? "allow" : "ask" };
	const result = parsePolicyDecision(await request("permissions.check", ctx.cwd, signal, { params: { action, resources } }));
	if (result.effect === "ask" && result.standing && (action !== "question" || resources.length !== 1 || resources[0] !== "operator")) {
		throw new Error("Unexpected Harmony standing permission scope.");
	}
	return result;
}

export async function checkPolicy(ctx: Pick<ExtensionContext, "cwd">, action: Action, resources: readonly string[],
	signal?: AbortSignal): Promise<Effect> {
	return (await policyDecision(ctx, action, resources, signal)).effect;
}
