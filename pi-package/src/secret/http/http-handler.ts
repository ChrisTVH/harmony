import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";
import { checkPolicy, interact } from "../../interaction/lifecycle.ts";
import type { SecretApprovals } from "../approvals.ts";
import { result, type SecretResult } from "../outcome.ts";
import type { SecretInput } from "../contract.ts";
import { API_BODY_BYTES, API_BATCH_STEPS, API_BATCH_BYTES } from "./api-limits.ts";
import { apiBindings, apiResource } from "./api-target.ts";
import { apiEnabled, useApi } from "./api.ts";
import { runApiBatch } from "./api-batch.ts";
import { ApiKeyLease } from "./api-lease.ts";

export async function handleHttp(ctx: ExtensionContext, params: SecretInput, signal: AbortSignal | undefined,
	declined: WeakSet<object>, approvals: SecretApprovals, apiLeases: WeakMap<object, ApiKeyLease>): Promise<SecretResult> {
	const manager = ctx.sessionManager;
	if (params.consumer === "api-catalog") {
		if (Object.keys(params).length !== 1 || !apiEnabled()) return result({ status: "rejected" });
		const profiles = [];
		for (const binding of apiBindings().values()) {
			if (await checkPolicy(ctx, "secret.api", [apiResource(binding)], signal) !== "deny") {
				profiles.push({ id: binding.id, label: binding.label, operation: binding.operation,
					method: binding.method, fields: binding.fields, output: binding.output.name,
					credential: "kind" in binding.auth ? "password" : "api-key", lifetime: binding.credentialLifetime ?? "session" });
			}
		}
		return { content: [{ type: "text", text: JSON.stringify({ profiles, limits: { bodyBytes: API_BODY_BYTES, batchSteps: API_BATCH_STEPS, batchBytes: API_BATCH_BYTES } }) }], details: { status: "api-catalog" } };
	}
	if (params.consumer === "api-request" || params.consumer === "api-batch") {
		const { apiTarget, apiBody } = params;
		const binding = apiTarget === undefined ? undefined : apiBindings().get(apiTarget);
		const isBatch = params.consumer === "api-batch";
		if (!apiEnabled() || (isBatch ? !params.batch || apiTarget || apiBody : !binding || !apiBody || params.batch) ||
			params.destination || params.commands || params.command || params.path) {
			return { content: [{ type: "text", text: "API request unavailable or invalid. Specify a supported target and a JSON body without credentials." }], details: { status: "unavailable" } };
		}
		if (declined.has(manager)) return result({ status: "retry-blocked" });
		const leaf = manager.getLeafId();
		const model = modelIdentity(ctx.model);
		if (!model) return result({ status: "rejected" });
		const current = (): boolean => ctx.sessionManager === manager && manager.getLeafId() === leaf && sameDestination(ctx.model, model);
		try {
			const existing = apiLeases.get(manager);
			const keyLease = existing ?? new ApiKeyLease();
			if (!existing) apiLeases.set(manager, keyLease);
			const reply = await interact(ctx, signal, active => isBatch ?
				runApiBatch(ctx, params.batch, active, current, keyLease, JSON.stringify(model), approvals) :
				binding && apiBody ? useApi(ctx, binding, apiBody, active, current, keyLease, JSON.stringify(model), approvals) :
				Promise.resolve(undefined));
			if (!reply || reply.status === "declined" || reply.status === "cancelled") declined.add(manager);
			return { content: [{ type: "text", text: reply?.text ?? "API request interrupted. Its outcome was not confirmed; do not retry automatically." }],
				details: { status: reply?.status ?? "cancelled" } };
		} catch {
			return { content: [{ type: "text", text: "No verified API result. Do not retry automatically." }], details: { status: "unavailable" } };
		}
	}
	return result({ status: "rejected" });
}
