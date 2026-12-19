import { homedir } from "node:os";
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  insetWelcomeRows,
  welcomeGeometry,
} from "../../src/tui/components/welcome.ts";
import { welcomeBanner } from "../../src/tui/components/welcome-wordmark.ts";
import { renderStartupInventory } from "../../src/tui/components/startup-inventory.ts";
import { harmonyStartupHeader } from "../../src/tui/components/startup-header.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import {
  pinStartupBanner,
  type SessionChromeHost,
} from "../../src/tui/host/welcome-banner.ts";
import { bindWelcomeResources } from "../../src/tui/host/welcome-resources.ts";
import { startupHost } from "../../src/tui/host/startup.ts";
import { startupInventory } from "../../src/tui/host/startup-inventory.ts";
import { AQUARELLE } from "../../src/tui/themes/default.ts";

export function registerHarmonyStartupHeader(
  pi: ExtensionAPI,
  welcomeVisible: () => boolean,
  chrome: SessionChromeHost,
): void {
  if (!hasHarmonyLauncherPresentation()) return;
  let host: ReturnType<typeof startupHost> | undefined;
  let sessionActive = false;
  pi.on("before_agent_start", () => {
    sessionActive = true;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "bashExecution") sessionActive = true;
  });
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // Use Pi's real per-block mouse targets and its persisted Hide thinking setting.
    ctx.ui.setHiddenThinkingLabel("▸ Reasoning");
    sessionActive = ctx.sessionManager
      .getBranch()
      .some(
        (entry) =>
          entry.type === "message" ||
          entry.type === "branch_summary" ||
          entry.type === "compaction",
      );
    chrome.hasProjectHeader = undefined;
    const project = ctx.cwd === homedir() ? "~" : basename(ctx.cwd) || ctx.cwd;
    const quiet = pi.getSettings().quietStartup;
    const verbose = process.argv.slice(2).includes("--verbose");
    const silent = quiet === true && !verbose;
    const runtime = await (host ??= startupHost());
    if (!runtime) return;
    const inventory = silent
      ? undefined
      : await startupInventory(process.env.HARMONY_PRIMARY_AGENT);
    ctx.ui.setHeader((tui, theme) => {
      const header = harmonyStartupHeader(
        theme,
        ctx.ui.getTheme(AQUARELLE) ?? theme,
        runtime.keys,
        runtime.version,
        verbose || quiet === false,
        inventory,
      );
      const compact = () => chrome.compactWelcomeVersions?.() !== undefined;
      const sessionLayout = () => sessionActive || compact();
      const pinned = pinStartupBanner(
        tui,
        theme,
        welcomeVisible,
        sessionLayout,
        project,
        () => chrome.readBranch?.(),
        {
          visible: () => !silent && compact(),
          render: (width) =>
            header.render(width, { showVersion: false, compactIntro: true }),
        },
        () => ctx.sessionManager.getSessionName(),
      );
      const hasProjectHeader = () =>
        Boolean(
          sessionLayout() &&
          pinned?.installed() &&
          tui.terminal.rows >= 8 &&
          !welcomeVisible(),
        );
      chrome.hasProjectHeader = hasProjectHeader;
      let unbind: (() => void) | undefined;
      const display = {
        ...header,
        dispose() {
          if (chrome.hasProjectHeader === hasProjectHeader)
            chrome.hasProjectHeader = undefined;
          unbind?.();
          unbind = undefined;
          pinned?.dispose();
        },
        render(width: number) {
          unbind ??= bindWelcomeResources(
            tui,
            display,
            theme,
            welcomeVisible,
            () => ctx.ui.getToolsExpanded(),
            () => sessionLayout() && !welcomeVisible(),
            pinned?.holdScrollPosition,
            silent,
          );
          if (!inventory) return [];
          if (!welcomeVisible()) {
            // Keep the intro pinned when possible; detailed inventory stays scrollable.
            if (compact())
              return header.renderCompactBody(
                width,
                Boolean(pinned?.installed() && tui.terminal.rows >= 12),
                ctx.ui.getToolsExpanded(),
              );
            if (hasProjectHeader() && !ctx.ui.getToolsExpanded()) return [];
            return header.render(width);
          }
          const banner = pinned?.installed()
            ? []
            : welcomeBanner(theme, width, tui.terminal.rows);
          const layout = welcomeGeometry(width, tui.terminal.rows);
          if (!ctx.ui.getToolsExpanded() || !layout) return banner;
          const rows = renderStartupInventory(
            theme,
            inventory,
            layout.width,
            false,
          );
          return [...banner, ...insetWelcomeRows(rows, layout.left)];
        },
      };
      return display;
    });
  });
}
