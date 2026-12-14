import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GrantEntry } from "./schema.ts";
import { grantStore } from "./store.ts";
import { reviewChoice } from "../interaction/review.ts";

type StandingDecision = "once" | "remember" | "saved";
const ALWAYS = "Always allow this exact scope";

export function useStanding(ctx: ExtensionContext, grant?: GrantEntry): boolean {
	if (!ctx.hasUI || !grant || ctx.signal?.aborted) return false;
	try { return grantStore().has(grant.key); }
	catch {
		ctx.ui.notify("Saved Harmony permissions unavailable. A fresh approval is required.", "warning");
		return false;
	}
}

export function saveStanding(ctx: ExtensionContext, grant?: GrantEntry): void {
	if (!ctx.hasUI || !grant || ctx.signal?.aborted) return;
	try {
		grantStore().save(grant.key, grant.label);
		ctx.ui.notify("Harmony permission saved. Revoke it with /harmony-permissions.", "info");
	} catch {
		ctx.ui.notify("Harmony could not save that permission. This approval was used once.", "warning");
	}
}

export async function decideStanding(ctx: ExtensionContext, title: string, detail: string, once: string,
	signal?: AbortSignal, grant?: GrantEntry): Promise<StandingDecision | undefined> {
	if (signal?.aborted || ctx.signal?.aborted) return undefined;
	if (useStanding(ctx, grant)) return "saved";
	return await reviewChoice(ctx, title, detail, once, signal, undefined, grant ? ALWAYS : undefined);
}

export function registerPermissions(pi: ExtensionAPI): void {
	pi.registerCommand("harmony-permissions", {
		description: "List and revoke saved Harmony permissions.",
		async handler(_args, ctx) {
			if (!ctx.hasUI) return;
			try {
				const store = grantStore();
				const entries = store.list();
				if (!entries.length) { ctx.ui.notify("No saved Harmony permissions.", "info"); return; }
				const labels = entries.map((entry, index) => {
					const chars = Array.from(entry.label);
					return `${index + 1}. ${chars.slice(0, 100).join("")}${chars.length > 100 ? "…" : ""}`;
				});
				const chosen = await ctx.ui.select("Saved Harmony permissions: select one to review for revocation", ["Close", ...labels]);
				const entry = entries[labels.indexOf(chosen ?? "")];
				if (!entry) return;
				const decision = await reviewChoice(ctx, "Revoke this saved Harmony permission?", entry.label, "Revoke");
				if (decision === "once" && !ctx.signal?.aborted) {
					const removed = store.revoke(entry.key);
					ctx.ui.notify(removed ? "Harmony permission revoked." : "That permission was already removed.", "info");
				}
			} catch { ctx.ui.notify("Saved Harmony permissions could not be managed safely.", "warning"); }
		},
	});
}
