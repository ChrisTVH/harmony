import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { recordLibraryOpen, recordLibraryTitle } from "../../src/sessions/library.ts";
import { registerCrossProjectOpen } from "../../src/sessions/open.ts";
import { createSessionDashboard } from "../../src/sessions/dashboard.ts";
import { createOrphanCommands } from "../../src/sessions/children/orphan-commands.ts";
import { createFamilyCommands } from "../../src/sessions/families/commands.ts";
import { installSessionCommand } from "../../src/tui/host/session-command.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export async function registerSessionDashboard(pi: ExtensionAPI): Promise<CommandRoute[]> {
	if (process.platform !== "linux" || !hasHarmonyLauncherPresentation()) return [];
	await installSessionCommand();
	const home = homedir();
	const dashboard = createSessionDashboard(home, registerCrossProjectOpen(pi));
	const families = createFamilyCommands();
	const orphans = createOrphanCommands();
	let pendingOpen: { owner: ExtensionContext["sessionManager"]; id: string; file: string | undefined; at: number } | undefined;
	async function flushOpen(ctx: ExtensionContext): Promise<void> {
		const pending = pendingOpen;
		if (!pending) return;
		const current = () => pendingOpen === pending && pending.owner === ctx.sessionManager &&
			pending.id === pending.owner.getSessionId() && pending.file === pending.owner.getSessionFile();
		if (current() && await recordLibraryOpen(home, ctx, pending.at, current).catch(() => false) && current()) {
			pendingOpen = undefined;
		}
	}
	pi.on("session_start", async ({ reason }, ctx) => {
		pendingOpen = undefined;
		families.reset();
		orphans.reset();
		dashboard.onSessionStart(ctx);
		if (ctx.mode === "tui" && reason !== "reload") {
			const owner = ctx.sessionManager;
			pendingOpen = { owner, id: owner.getSessionId(), file: owner.getSessionFile(), at: Date.now() };
			await flushOpen(ctx);
			await recordLibraryTitle(home, ctx).catch(() => {});
		}
	});
	pi.on("session_info_changed", (_event, ctx) => {
		if (ctx.mode === "tui") void recordLibraryTitle(home, ctx).catch(() => {});
	});
	// Pi has only reserved a filename on a fresh start; a turn persists the
	// journal first. Retain the original opening time in memory until then.
	pi.on("agent_end", (_event, ctx) => flushOpen(ctx));
	pi.on("session_shutdown", async (_event, ctx) => {
		families.reset();
		orphans.reset();
		dashboard.onSessionShutdown();
		await flushOpen(ctx);
		pendingOpen = undefined;
	});
	pi.on("input", ({ text, source }, ctx) => dashboard.onInput(text, source, ctx));
	return [...dashboard.routes, ...families.routes, ...orphans.routes];
}
