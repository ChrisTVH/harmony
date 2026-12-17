import { pagedActions, pagedChoice, type Choice } from "../tui/components/paged-choice.ts";
import { HarmonyError } from "../transport/request.ts";
import { checkPolicy, interact, stopTurn, type InteractionContext } from "./lifecycle.ts";

export interface ReviewScope {
	action: Exclude<Parameters<typeof checkPolicy>[1], "question">;
	resources: readonly string[];
}

export type ReviewAuthority = ReviewScope | ((signal: AbortSignal) => Promise<void>);

async function assertReviewPolicy(ctx: InteractionContext, signal: AbortSignal, scope?: ReviewAuthority): Promise<void> {
	if (typeof scope === "function") return scope(signal);
	if (scope && await checkPolicy(ctx, scope.action, scope.resources, signal) === "deny") {
		throw new HarmonyError("review", "permission_denied", "Operation blocked by the local permission policy.");
	}
}

/** Require a positive action after every page has been shown; no user-response timer. */
export async function reviewChoice(
	ctx: InteractionContext,
	title: string,
	body: string,
	accept: string,
	signal?: AbortSignal,
	scope?: ReviewAuthority,
	always?: string,
): Promise<"once" | "remember" | undefined> {
	return await interact(ctx, signal, async review => {
		await assertReviewPolicy(ctx, review, scope);
		const choice = await pagedChoice(ctx.ui, title, body, accept, review, always, ctx.mode === "tui");
		if (!choice || review.aborted) return undefined;
		await assertReviewPolicy(ctx, review, scope);
		return review.aborted ? undefined : choice;
	});
}

export async function reviewPages(ctx: InteractionContext, title: string, body: string, accept: string,
	signal?: AbortSignal, scope?: ReviewAuthority): Promise<boolean> {
	const accepted = await reviewChoice(ctx, title, body, accept, signal, scope);
	if (!accepted) stopTurn(ctx);
	return accepted === "once";
}

/** Show several distinct review resolutions without conflating their scopes. */
export async function reviewActions<Key extends string>(
	ctx: InteractionContext, title: string, body: string, choices: readonly Choice<Key>[],
	signal?: AbortSignal, scope?: ReviewAuthority,
): Promise<Key | undefined> {
	return await interact(ctx, signal, async review => {
		await assertReviewPolicy(ctx, review, scope);
		const choice = await pagedActions(ctx.ui, title, body, choices, review, ctx.mode === "tui");
		if (choice === undefined || review.aborted) return undefined;
		await assertReviewPolicy(ctx, review, scope);
		return review.aborted ? undefined : choice;
	});
}
