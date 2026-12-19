import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import {
  installCleanExitDefault,
  styleNextResumeNotice,
} from "../../src/tui/host/session-exit.ts";

import { installCleanSuspend } from "../../src/tui/host/session-suspend.ts";

export function registerHarmonySessionExit(pi: ExtensionAPI): void {
  if (!hasHarmonyLauncherPresentation()) return;
  let release: (() => void) | undefined;
  let releaseSuspend: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    release?.();
    releaseSuspend?.();
    release = undefined;
    releaseSuspend = undefined;
    if (ctx.mode === "tui") {
      [release, releaseSuspend] = await Promise.all([
        installCleanExitDefault(),
        installCleanSuspend(() => {
          const theme = ctx.ui.theme;
          return (
            theme.fg("accent", "▌ ") +
            theme.bold(theme.fg("text", "Harmony suspended")) +
            theme.fg("muted", " · Run ") +
            theme.bold(theme.fg("text", "fg")) +
            theme.fg("muted", " to return.")
          );
        }),
      ]);
    }
  });
  pi.on("session_shutdown", ({ reason }, ctx) => {
    // Pi has already stopped the interactive TUI on /q. Never leave
    // the default attached on reload or when a session is replaced.
    release?.();
    releaseSuspend?.();
    releaseSuspend = undefined;
    release =
      reason === "quit" && ctx.mode === "tui"
        ? styleNextResumeNotice(ctx)
        : undefined;
  });
}
