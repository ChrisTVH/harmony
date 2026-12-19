import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installColoredFooter } from "../../src/tui/host/footer.ts";
import type { SessionChromeHost } from "../../src/tui/host/welcome-banner.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export function registerHarmonyFooter(
  pi: ExtensionAPI,
  welcomeVisible: () => boolean,
  chrome: SessionChromeHost,
): void {
  if (!hasHarmonyLauncherPresentation()) return;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    chrome.readBranch = undefined;
    installColoredFooter(
      ctx.ui,
      process.env.HARMONY_PRIMARY_AGENT ?? "Harmony",
      welcomeVisible,
      chrome,
    );
  });
}
