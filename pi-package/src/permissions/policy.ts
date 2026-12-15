import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { request, requestSecretAuthority } from "../transport/request.ts";
import { parsePolicyDecision, type PolicyDecision } from "./schema.ts";

export type Action = "secret.probe" | "secret.sudo" | "secret.api" | "secret.ssh" | "secret.ssh.command" | "skill" | "external_directory" | "subagent" | "delegate" | "delegate.propose" | "delegate.review" | "delegate.check" | "question" | "patch.syntax" | "patch.apply" | "terminal.exec" | "terminal.input" | "web.fetch" | "web.search" | "plan.read" | "plan.write";
export type Effect = PolicyDecision["effect"];

export async function policyDecision(ctx: Pick<ExtensionContext, "cwd">, action: Action, resources: readonly string[],
	signal?: AbortSignal): Promise<PolicyDecision> {
	signal?.throwIfAborted();
	if (process.env.HARMONY_PERMISSION_RULES === undefined) return { effect: action === "question" || action === "plan.read" || action === "plan.write" ? "allow" : "ask" };
	const params = { action, resources };
	const result = parsePolicyDecision(action.startsWith("secret.") ?
		await requestSecretAuthority("permissions.check", ctx.cwd, signal, params) :
		await request("permissions.check", ctx.cwd, signal, { params }));
	if (result.effect === "ask" && result.standing && (action !== "question" || resources.length !== 1 || resources[0] !== "operator")) {
		throw new Error("Unexpected Harmony standing permission scope.");
	}
	if (result.effect === "ask" && result.fresh_review !== undefined && action !== "secret.ssh.command") {
		throw new Error("Unexpected Harmony fresh review scope.");
	}
	return result;
}

export async function checkPolicy(ctx: Pick<ExtensionContext, "cwd">, action: Action, resources: readonly string[],
	signal?: AbortSignal): Promise<Effect> {
	return (await policyDecision(ctx, action, resources, signal)).effect;
}
