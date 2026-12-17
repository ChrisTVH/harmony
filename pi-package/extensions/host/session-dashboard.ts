import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { createSessionDashboard } from "../../src/sessions/dashboard.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export function registerSessionDashboard(pi: ExtensionAPI): CommandRoute[] {
	if (process.platform !== "linux" || !hasHarmonyLauncherPresentation()) return [];
	const dashboard = createSessionDashboard();
	pi.on("session_start", (_event, ctx) => dashboard.onSessionStart(ctx));
	pi.on("session_shutdown", () => dashboard.onSessionShutdown());
	pi.on("input", ({ text, source }, ctx) => dashboard.onInput(text, source, ctx));
	return dashboard.routes;
}
