import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HarmonyError } from "../transport/request.ts";
import { checkPolicy, interact, stopTurn } from "./lifecycle.ts";

type ReviewScope = {
	action: Exclude<Parameters<typeof checkPolicy>[1], "question">;
	resources: readonly string[];
};

async function assertReviewPolicy(ctx: ExtensionContext, scope?: ReviewScope, signal?: AbortSignal): Promise<void> {
	if (scope && await checkPolicy(ctx, scope.action, scope.resources, signal) === "deny") {
		throw new HarmonyError("review", "permission_denied", "Operation blocked by the local permission policy.");
	}
}

/** Require a positive action after every page has been shown; no user-response timer. */
export async function reviewChoice(
	ctx: ExtensionContext,
	title: string,
	body: string,
	accept: string,
	signal?: AbortSignal,
	scope?: ReviewScope,
	always?: string,
): Promise<"once" | "remember" | undefined> {
	await assertReviewPolicy(ctx, scope, signal);
	const rows = body.split("\n").flatMap((line) => {
		const chars = Array.from(line);
		const pieces: string[] = [];
		for (let start = 0; start < chars.length; start += 64) {
			pieces.push((start > 0 ? "↪ " : "") + chars.slice(start, start + 64).join(""));
		}
		return pieces.length ? pieces : [""];
	});
	const perPage = 7;
	const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
	const accepted = await interact(ctx, signal, async review => {
		let page = 0;
		for (;;) {
			if (review.aborted) return undefined;
			const last = page === pageCount - 1;
			const next = last ? accept : "Next page";
			const options = ["Cancel", ...(page > 0 ? ["Previous page"] : []), next, ...(last && always ? [always] : [])];
			const choice = await ctx.ui.select(
				`${title} (${page + 1}/${pageCount})\n${rows.slice(page * perPage, (page + 1) * perPage).join("\n")}`,
				options,
				{ signal: review, blockedKind: "permission" },
			);
			if (review.aborted) return undefined;
			if (choice === "Previous page" && page > 0) page--;
			else if (choice === next && !last) page++;
			else {
				if (!last || (choice !== next && (!always || choice !== always))) return undefined;
				await assertReviewPolicy(ctx, scope, review);
				return review.aborted ? undefined : choice === next ? "once" as const : "remember" as const;
			}
		}
	});
	return accepted;
}

export async function reviewPages(ctx: ExtensionContext, title: string, body: string, accept: string,
	signal?: AbortSignal, scope?: ReviewScope): Promise<boolean> {
	const accepted = await reviewChoice(ctx, title, body, accept, signal, scope);
	if (!accepted) stopTurn(ctx);
	return accepted === "once";
}
