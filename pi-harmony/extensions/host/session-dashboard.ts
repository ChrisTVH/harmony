import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { createSessionDashboard } from "../../src/sessions/dashboard.ts";
import { createOrphanCommands } from "../../src/sessions/children/orphan-commands.ts";
import { createFamilyCommands } from "../../src/sessions/families/commands.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export function registerSessionDashboard(pi: ExtensionAPI): CommandRoute[] {
	if (process.platform !== "linux" || !hasHarmonyLauncherPresentation()) return [];
	const dashboard = createSessionDashboard();
	const families = createFamilyCommands();
	const orphans = createOrphanCommands();
	pi.on("session_start", (_event, ctx) => { families.reset(); orphans.reset(); dashboard.onSessionStart(ctx); });
	pi.on("session_shutdown", () => { families.reset(); orphans.reset(); dashboard.onSessionShutdown(); });
	pi.on("input", ({ text, source }, ctx) => dashboard.onInput(text, source, ctx));
	return [...dashboard.routes, ...families.routes, ...orphans.routes];
}
