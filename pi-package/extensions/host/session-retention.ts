import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { sessionRetentionPreferences } from "../../src/preferences/operator.ts";
import { previewRetention } from "../../src/sessions/retention.ts";
import { notifyOperator } from "../../src/tui/host/operator.ts";

export function registerSessionRetention(pi: ExtensionAPI): CommandRoute[] {
	if (process.platform !== "linux") return [];
	let generation = 0;
	const home = homedir();
	const root = join(home, ".pi", "harmony", "sessions");
	async function run(ctx: ExtensionContext, startup: boolean): Promise<void> {
		if (!ctx.hasUI) return;
		const token = generation;
		const owner = ctx.sessionManager;
		const active = owner.getSessionId();
		const file = owner.getSessionFile();
		const policy = sessionRetentionPreferences(ctx);
		if (!policy || owner.getSessionDir() !== root || !file || dirname(file) !== root) {
			if (!startup) notifyOperator(ctx.ui, "Session retention preview requires valid preferences and a saved session in Harmony's default directory.", "warning");
			return;
		}
		const current = () => token === generation && owner.getSessionId() === active && owner.getSessionFile() === file
			&& sessionRetentionPreferences(ctx) === policy;
		try {
			const preview = await previewRetention(home, { id: active, filename: basename(file) }, policy, Date.now(), startup ? current : undefined);
			if (!current() || (startup && (!preview || (!preview.candidates && !preview.truncated)))) return;
			if (!preview) {
				notifyOperator(ctx.ui, "Harmony's session directory is unavailable.", "warning");
				return;
			}
			const count = preview.truncated ? `At least ${preview.candidates} (partial scan)` : String(preview.candidates);
			notifyOperator(ctx.ui, `Session retention preview: ${count} candidate(s) after ${policy.archive_after_days} days without writes. No sessions changed.`, "info");
		} catch {
			if (current() && !startup) notifyOperator(ctx.ui, "Session retention preview unavailable. No sessions changed.", "warning");
		}
	}
	pi.on("session_start", (event, ctx) => {
		++generation;
		if (event.reason === "startup") void run(ctx, true);
	});
	pi.on("session_shutdown", () => { ++generation; });
	return [{ group: "sessions", action: "retention-preview", description: "Preview inactive Harmony sessions without changing them.",
		async run(ctx) { await run(ctx, false); } }];
}
