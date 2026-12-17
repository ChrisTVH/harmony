import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installColoredFooter } from "../../src/tui/host/footer.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export function registerHarmonyFooter(pi: ExtensionAPI): void {
	if (!hasHarmonyLauncherPresentation()) return;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") installColoredFooter(ctx.ui);
	});
}
