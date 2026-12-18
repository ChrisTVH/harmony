import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	approvedBatchPlan, captureMediatedWeb, checkMediatedWeb, isMediatedWeb, webBackendDirectory, webReviewPolicy, webReviewRecipient,
} from "../../codemode/effects/web/mediated-web.ts";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";
import { reviewPages } from "../../interaction/review.ts";
import { automaticReview } from "../../permissions/policy.ts";
import type { request } from "../../transport/request.ts";
import { prepareFetch } from "../request-plan.ts";
import { UNTRUSTED_WEB, webEvidence } from "../shared/evidence.ts";
import type { fetchDocument } from "./document.ts";
import { parseFetched, parseRedirect } from "./schema.ts";
import { formatFetched, type FetchFormat } from "./text.ts";

export async function executeWebFetch(
	id: string, { url, format = "markdown", timeout = 30 }: { url: string; format?: FetchFormat; timeout?: number },
	signal: AbortSignal | undefined, ctx: ExtensionToolContext, invoke: typeof request, fetch: typeof fetchDocument,
): Promise<AgentToolResult<unknown>> {
	const owner = ctx.sessionManager;
	const session = owner.getSessionId();
	const project = ctx.cwd;
	const branch = owner.getLeafId();
	const initial = ctx.model;
	const model = modelIdentity(initial);
	const scoped = () => {
		signal?.throwIfAborted();
		ctx.signal?.throwIfAborted();
		if (ctx.sessionManager !== owner || owner.getSessionId() !== session || ctx.cwd !== project ||
			owner.getLeafId() !== branch ||
			(model ? !sameDestination(ctx.model, model) : initial !== undefined || ctx.model !== undefined)) {
			throw new Error("The original web fetch scope changed.");
		}
	};
	scoped();
	if (!ctx.hasUI) throw new Error("Web fetch requires interactive operator approval.");
	const tool = "harmony_webfetch";
	const cwd = webBackendDirectory(ctx, tool);
	const mediated = isMediatedWeb(ctx, tool);
	const approved = approvedBatchPlan(ctx, tool, { kind: "fetch", url });
	const reviewSignal = signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal;
	const plan = approved ?? await prepareFetch(url, id, cwd, reviewSignal, invoke);
	scoped();
	if (plan.kind !== "fetch") throw new Error("Invalid fetch approval.");
	let destination = plan.url;
	if (!approved) {
		const automatic = await automaticReview({ cwd, sessionManager: owner }, "web.fetch", [destination], reviewSignal);
		scoped();
		if (!automatic && !await reviewPages(ctx, "Fetch this public URL?", destination + webReviewRecipient(ctx, tool),
			"Fetch this URL", reviewSignal, webReviewPolicy(ctx, tool, "web.fetch", destination))) {
			throw new Error("Web fetch was not approved. No request was sent.");
		}
	}
	const seen = new Set([destination]);
	let remaining = timeout * 1000;
	let response: unknown;
	while (true) {
		scoped();
		checkMediatedWeb(ctx, tool);
		if (remaining <= 0) throw new Error("The web fetch exceeded its network deadline.");
		const hopBudget = AbortSignal.timeout(Math.ceil(remaining));
		const hopSignal = reviewSignal ? AbortSignal.any([hopBudget, reviewSignal]) : hopBudget;
		const started = performance.now();
		response = await fetch(destination, cwd, hopSignal, {
			format, timeout: Math.ceil(remaining / 1000), reportRedirect: !mediated,
		});
		remaining -= performance.now() - started;
		hopSignal.throwIfAborted();
		scoped();
		const redirect = parseRedirect(response, destination);
		if (!redirect) break;
		if (mediated) throw new Error("A mediated web fetch cannot change its reviewed destination.");
		if (seen.has(redirect.redirect_url) || seen.size > 10) {
			throw new Error("Web fetch stopped at a redirect loop or exceeded 10 redirects.");
		}
		const next = await prepareFetch(redirect.redirect_url, id, cwd, reviewSignal, invoke);
		scoped();
		if (!await reviewPages(ctx, "Follow this HTTPS redirect?",
			`From: ${destination}\nTo: ${next.url}`, "Fetch redirect target", reviewSignal,
			webReviewPolicy(ctx, tool, "web.fetch", next.url))) {
			throw new Error("The redirect was not approved. Its destination was not contacted.");
		}
		destination = next.url;
		seen.add(destination);
	}
	const result = parseFetched(response, destination);
	const { text, mode, truncated } = formatFetched(result.content_type, result.text, format, destination);
	const evidence = webEvidence(destination, text, truncated);
	if (captureMediatedWeb(ctx, tool, destination, evidence.text)) {
		return { content: [{ type: "text", text: "Reviewed web evidence delivered privately to the foreground script." }], details: {} };
	}
	return {
		content: [{ type: "text" as const, text: evidence.text }],
		details: { url: destination, content_type: result.content_type, mode, trust: UNTRUSTED_WEB, truncated: evidence.truncated },
	};
}
