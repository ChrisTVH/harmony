import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harmonyStartupHeader } from "../../src/tui/components/startup-header.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import { startupHost } from "../../src/tui/host/startup.ts";
import { startupInventory } from "../../src/tui/host/startup-inventory.ts";
import { AQUARELLE } from "../../src/tui/themes/default.ts";

export function registerHarmonyStartupHeader(pi: ExtensionAPI): void {
	if (!hasHarmonyLauncherPresentation()) return;
	let host: ReturnType<typeof startupHost> | undefined;
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const quiet = pi.getSettings().quietStartup;
		const verbose = process.argv.slice(2).includes("--verbose");
		if (quiet === true && !verbose) return;
		const runtime = await (host ??= startupHost());
		if (!runtime) return;
		const inventory = await startupInventory(process.env.HARMONY_PRIMARY_AGENT);
		ctx.ui.setHeader((_tui, theme) => harmonyStartupHeader(
			theme, ctx.ui.getTheme(AQUARELLE) ?? theme, runtime.keys, runtime.version, verbose || quiet === false, inventory,
		));
	});
}
