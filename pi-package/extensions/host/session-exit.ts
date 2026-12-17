import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import { installCleanExitDefault, styleNextResumeNotice } from "../../src/tui/host/session-exit.ts";

export function registerHarmonySessionExit(pi: ExtensionAPI): void {
	if (!hasHarmonyLauncherPresentation()) return;
	let release: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		release?.();
		release = ctx.mode === "tui" ? await installCleanExitDefault() : undefined;
	});
	pi.on("session_shutdown", ({ reason }, ctx) => {
		// Pi has already stopped the interactive TUI on /q. Never leave
		// the default attached on reload or when a session is replaced.
		release?.();
		release = reason === "quit" && ctx.mode === "tui" ? styleNextResumeNotice(ctx) : undefined;
	});
}
