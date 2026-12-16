import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { readSessionRetentionPreferences } from "../../src/preferences/operator.ts";
import { previewRetention } from "../../src/sessions/retention.ts";
import { applyRetention, planRetention } from "../../src/sessions/retention-archive.ts";
import { SessionWritersBusy, withExclusiveRetention } from "../../src/sessions/retention-lock.ts";
import { confirmChoice, notifyOperator } from "../../src/tui/host/operator.ts";

export function registerSessionRetention(pi: ExtensionAPI): CommandRoute[] {
	if (process.platform !== "linux") return [];
	let generation = 0;
	const home = homedir();
	const root = join(home, ".pi", "harmony", "sessions");
	let running = false;
	async function run(ctx: ExtensionContext, mode: "startup" | "preview" | "cleanup"): Promise<void> {
		if (!ctx.hasUI || running) return;
		const startup = mode === "startup";
		const token = generation;
		const owner = ctx.sessionManager;
		const active = owner.getSessionId();
		const file = owner.getSessionFile();
		if (owner.getSessionDir() !== root || !file || dirname(file) !== root) {
			if (!startup) notifyOperator(ctx.ui, "Session retention requires a saved session in Harmony's default directory.", "warning");
			return;
		}
		const current = () => token === generation && owner.getSessionId() === active && owner.getSessionFile() === file;
		const exclude = { id: active, filename: basename(file) };
		const now = Date.now();
		running = true;
		try {
			const policy = await readSessionRetentionPreferences(ctx.cwd);
			if (!current()) return;
			if (!policy) {
				if (!startup) notifyOperator(ctx.ui, "Session retention requires valid preferences.", "warning");
				return;
			}
			if (startup && (!policy.auto_cleanup || !policy.startup_check_hours)) return;
			if (mode === "preview") {
				const preview = await previewRetention(home, exclude, policy, now);
				if (!current()) return;
				const count = preview?.truncated ? `At least ${preview.candidates} (partial scan)` : String(preview?.candidates ?? 0);
				notifyOperator(ctx.ui, `Session retention preview: ${count} inactive session(s). No sessions changed.`, "info");
				return;
			}
			const plan = await withExclusiveRetention(home, async () => {
				if (!current()) return;
				if (startup && !await previewRetention(home, exclude, policy, now, current)) return;
				return planRetention(home, exclude, policy, now);
			});
			if (!current() || !plan) return;
			const summary = `Archive ${plan.archive.length} inactive session(s); permanently delete ${plan.purge.length} expired archive(s).`
				+ (plan.more ? " This pass is limited; run cleanup again for the rest." : "");
			if (!plan.archive.length && !plan.purge.length) {
				if (!startup || plan.more) notifyOperator(ctx.ui, plan.more
					? "No eligible sessions in this bounded scan. Remaining sessions were left unchanged."
					: "No eligible sessions or archives. Linked or otherwise protected sessions are kept.", "info");
				return;
			}
			if ((!startup || policy.confirm_auto_cleanup) &&
				!await confirmChoice(ctx.ui, "Clean up Harmony sessions?", summary)) return;
			if (!current()) return;
			const result = await withExclusiveRetention(home, async () => {
				const fresh = await readSessionRetentionPreferences(ctx.cwd);
				if (!current() || JSON.stringify(fresh) !== JSON.stringify(policy)) {
					return { archived: 0, deleted: 0, skipped: 0, stopped: true };
				}
				return applyRetention(home, exclude, policy, now, plan, current);
			});
			const skipped = result.skipped ? ` ${result.skipped} action(s) skipped; protected or changed files were kept.` : "";
			if (result.stopped && current()) notifyOperator(ctx.ui, "Session cleanup stopped because the reviewed state changed.", "warning");
			if (!startup || (policy.notify_auto_deletion && result.deleted > 0)) {
				notifyOperator(ctx.ui, `Session cleanup: archived ${result.archived}; permanently deleted ${result.deleted}.${skipped}`, "info");
			} else if (result.skipped && !result.archived) {
				notifyOperator(ctx.ui, "Session cleanup kept protected or changed sessions.", "info");
			}
		} catch (error) {
			if (!current()) return;
			const warning = error instanceof SessionWritersBusy ? "Close the other Harmony Pi windows and try again." :
				"Check that you started Pi with the updated Harmony launcher and that its session directories and files are valid.";
			if (!startup || (!(error instanceof SessionWritersBusy) && process.env.HARMONY_RETENTION_LEASE)) {
				notifyOperator(ctx.ui, `Session cleanup unavailable. ${warning}`, "warning");
			}
		} finally { running = false; }
	}
	pi.on("session_start", (event, ctx) => {
		++generation;
		if (event.reason === "startup") void run(ctx, "startup");
	});
	pi.on("session_shutdown", () => { ++generation; });
	return [
		{ group: "sessions", action: "retention-preview", description: "Preview inactive Harmony sessions without changing them.",
			async run(ctx) { await run(ctx, "preview"); } },
		{ group: "sessions", action: "cleanup", description: "Review and clean up expired Harmony sessions.",
			async run(ctx) { await run(ctx, "cleanup"); } },
	];
}
