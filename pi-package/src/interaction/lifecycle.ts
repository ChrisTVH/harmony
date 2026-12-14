import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { request } from "../transport/request.ts";

type Action = "question" | "patch.apply" | "terminal.exec" | "terminal.input" | "web.fetch" | "web.search";
type Effect = "allow" | "ask" | "deny";

const active = new WeakMap<object, AbortController>();
const owner = (ctx: ExtensionContext) => ctx.sessionManager ?? ctx.ui;

export function cancelInteraction(ctx: ExtensionContext): void {
	active.get(owner(ctx))?.abort();
}

export function stopTurn(ctx: ExtensionContext): void {
	ctx.abort?.();
}

/** One live request per session. Cancellation beats a late or duplicated response. */
export async function interact<T>(
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
	if (!ctx.hasUI) throw new Error("This interaction requires an interactive operator.");
	if (signal?.aborted || ctx.signal?.aborted) return undefined;
	const key = owner(ctx);
	const manager = ctx.sessionManager;
	const leaf = manager?.getLeafId();
	if (active.has(key)) throw new Error("Another operator interaction is already pending in this session.");
	const controller = new AbortController();
	const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
	active.set(key, controller);
	let release!: () => void;
	const stopped = new Promise<undefined>(resolve => { release = () => resolve(undefined); });
	combined.addEventListener("abort", release, { once: true });
	try {
		if (combined.aborted) return undefined;
		const result = await Promise.race([stopped, run(combined)]);
		if (combined.aborted || ctx.sessionManager !== manager || manager?.getLeafId() !== leaf) return undefined;
		return result;
	} finally {
		combined.removeEventListener("abort", release);
		controller.abort();
		active.delete(key);
	}
}

export async function policyDecision(
	ctx: ExtensionContext,
	action: Action,
	resources: readonly string[],
	signal?: AbortSignal,
): Promise<{ effect: Effect; standing?: unknown }> {
	signal?.throwIfAborted();
	// Preserve operation-specific defaults with older binaries unless the operator opted into policy.
	if (process.env.HARMONY_PERMISSION_RULES === undefined) return { effect: action === "question" ? "allow" : "ask" };
	const result = await request("permissions.check", ctx.cwd, signal, { params: { action, resources } }) as { effect?: unknown; standing?: unknown };
	if (result?.effect === "deny" || result?.effect === "ask" || result?.effect === "allow") return { effect: result.effect, standing: result.standing };
	throw new Error("Invalid Harmony permission policy result.");
}


export async function checkPolicy(ctx: ExtensionContext, action: Action, resources: readonly string[], signal?: AbortSignal): Promise<Effect> {
	return (await policyDecision(ctx, action, resources, signal)).effect;
}
