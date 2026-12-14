import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { HarmonyError, request } from "../transport/request.ts";
import { JsonlSessionClient } from "../transport/session.ts";
import { physicalDestination, recipientLabel, restrictedDelivery, sameDestination } from "../interaction/delivery.ts";
import { quotedField } from "../interaction/quote.ts";
import { stopTurn } from "../interaction/lifecycle.ts";
import { decideStanding, saveStanding } from "../permissions/operator.ts";
import { exactGrant } from "../permissions/store.ts";

const TOOL = "harmony_ls";
const MARKER = "harmony_list_delivery";
const RECEIPT = "[Harmony: approved directory entries were not retained for replay.]";
const delivery = restrictedDelivery(MARKER, RECEIPT,
	msg => msg.role === "toolResult" && msg.toolName === TOOL,
	msg => !!msg.details && typeof msg.details === "object" && MARKER in msg.details);

function render(result: unknown) {
	return JSON.stringify(result).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		char => char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

export async function discover(operation: string, id: string, params: unknown, signal: AbortSignal | undefined, ctx: ExtensionContext) {
	const result = await request(operation, ctx.cwd, signal, { id, params });
	return { content: [{ type: "text" as const, text: render(result) }], details: result };
}

type ListRequest = { path?: string; limit?: number; after?: string };
type Review = { review_id: string; path: string; workspace: string; limit: number; after: string | null; standing?: unknown };

function exactReview(value: unknown, input: ListRequest, cwd: string): Review {
	if (!value || typeof value !== "object") throw new Error("Invalid directory listing review.");
	const result = value as Review;
	const normalized = (input.path ?? ".").split("/").filter(part => !!part && part !== ".").join("/") || ".";
	if (typeof result.review_id !== "string" || !/^[0-9a-f]+-[0-9a-f]+-[0-9]+$/u.test(result.review_id) ||
		result.path !== normalized || result.workspace !== realpathSync(cwd) ||
		result.limit !== (input.limit ?? 100) || result.after !== (input.after ?? null)) {
		throw new Error("The listing review did not match the requested directory page.");
	}
	return result;
}

async function list(id: string, input: ListRequest, signal: AbortSignal | undefined, ctx: ExtensionContext) {
	const sameBranch = delivery.fence(ctx);
	try {
		return await discover("fs.list", id, input, signal, ctx);
	} catch (error) {
		if (!(error instanceof HarmonyError) || error.code !== "permission_required" || !ctx.hasUI) throw error;
	}
	const recipient = physicalDestination(ctx.model);
	if (!recipient) throw new Error("An approved listing requires a verified model recipient.");
	const assertCurrent = () => {
		signal?.throwIfAborted();
		ctx.signal?.throwIfAborted();
		if (!sameBranch()) throw new Error("The directory listing no longer belongs to this session branch.");
		if (!sameDestination(ctx.model, recipient)) throw new Error("The selected model changed; request the listing again.");
	};
	const deadline = () => signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
	const client = new JsonlSessionClient(ctx.cwd, { HARMONY_TERMINAL_TRUSTED: "0" }, "Harmony listing", true);
	let remember: (() => void) | undefined;
	let content: { type: "text"; text: string }[];
	try {
		const preview = exactReview(await client.request("fs.list_prepare", input, deadline()), input, ctx.cwd);
		assertCurrent();
		const grant = exactGrant(preview.standing, ctx.cwd, "list.page",
			[preview.path, preview.after, preview.limit, recipient],
			JSON.stringify([preview.path, preview.after, preview.limit, recipientLabel(recipient)]));
		const detail = [
			"Scope: one page of names and entry types; no recursion or file contents",
			"Working directory: " + quotedField(preview.workspace),
			"Directory: " + quotedField(preview.path),
			"After: " + (preview.after === null ? "(first page)" : quotedField(preview.after)),
			"Maximum entries: " + preview.limit,
			"Model: " + quotedField(recipientLabel(recipient)),
			...(grant ? [grant.label, "Always allows this same page to include future entries."] : []),
		].join("\n");
		const choice = await decideStanding(ctx, "Send this directory page to the selected model?", detail, "List this page once", signal, grant);
		if (!choice) {
			stopTurn(ctx);
			throw new Error("Directory listing declined. No entries were returned.");
		}
		assertCurrent();
		const result = await client.request("fs.list_approve", { review_id: preview.review_id }, deadline()) as { path?: unknown; entries?: unknown };
		if (result?.path !== preview.path || !Array.isArray(result.entries) || result.entries.length > preview.limit) {
			throw new Error("Harmony returned a different directory page than requested.");
		}
		content = [{ type: "text", text: render(result) }];
		if (choice === "remember") remember = () => saveStanding(ctx, grant);
	} finally {
		await client.close(true);
	}
	assertCurrent();
	const staged = delivery.stage(ctx, TOOL, id, recipient, content);
	remember?.();
	return staged;
}

export function registerListing(pi: ExtensionAPI) {
	pi.on("context", (event, ctx) => {
		const messages = delivery.project(event.messages, ctx);
		if (messages) return { messages };
	});
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (delivery.used(ctx)) return { action: "stop" };
	});
	pi.on("agent_end", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("model_select", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("session_tree", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("session_shutdown", (_event, ctx) => { delivery.clear(ctx); });
	pi.registerTool({
		name: TOOL,
		label: "List workspace directory",
		description: "List one directory without following links. Pass next_after as after for the next page. If a review is required, call alone; approval covers only this page.",
		parameters: Type.Object({
			path: Type.Optional(Type.String({ maxLength: 4096, description: "Path relative to the workspace; defaults to ." })),
			after: Type.Optional(Type.String({ maxLength: 255, description: "Continue after this name, from next_after." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		execute: (id, params, signal, _update, ctx) => list(id, params, signal, ctx),
	});
}
