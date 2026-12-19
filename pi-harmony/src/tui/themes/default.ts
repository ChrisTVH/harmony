import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { hasHarmonyLauncherPresentation } from "../host/launch.ts";

export const AQUARELLE = "aquarelle-cymbidum";

type ThemeUi = Pick<ExtensionContext["ui"], "getTheme" | "setTheme">;

/** An instance applies for this UI without saving a global Pi setting. */
export function applyHarmonyThemeDefault(ui: ThemeUi, selected: unknown): void {
  if (selected !== undefined) return;
  const theme = ui.getTheme(AQUARELLE);
  if (theme) ui.setTheme(theme);
}

export function registerHarmonyThemeDefault(pi: ExtensionAPI): void {
  if (!hasHarmonyLauncherPresentation()) return;
  // Pi keeps the launch theme in its UI controller, not in the session settings snapshot.
  if (process.argv.slice(2).includes("--use-theme")) return;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) applyHarmonyThemeDefault(ctx.ui, pi.getSettings().theme);
  });
}
