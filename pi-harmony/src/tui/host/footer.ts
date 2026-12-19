import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  hasSessionGutter,
  SESSION_GUTTER,
  sessionFooterContext,
} from "../components/session-chrome.ts";
import { centerWelcomeLine, welcomeVersionRow } from "../components/welcome.ts";
import type { SessionChromeHost } from "./welcome-banner.ts";
import { formatFooterStats } from "../components/footer-colors.ts";

const PROBE = "harmony.internal.footer-layout";

/** Pi's header, chat, editor and footer containers are top-level TUI children. */
function nativeFooter(tui: TUI): Component | undefined {
  const matches: Component[] = [];
  for (const container of tui.children) {
    if (!("children" in container) || !Array.isArray(container.children))
      continue;
    for (const child of container.children as Component[]) {
      if (
        "setSession" in child &&
        typeof child.setSession === "function" &&
        "setAutoCompactEnabled" in child &&
        typeof child.setAutoCompactEnabled === "function"
      ) {
        matches.push(child);
      }
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function installColoredFooter(
  ui: ExtensionUIContext,
  agent: string,
  welcomeVisible: () => boolean,
  chrome: SessionChromeHost,
): void {
  let base: Component | undefined;
  // The footer factory runs after Pi removes the original footer. Borrow the
  // TUI via a synchronous, empty widget factory before replacing anything.
  ui.setWidget(
    PROBE,
    (tui) => {
      base = nativeFooter(tui);
      return { render: () => [], invalidate() {} };
    },
    { placement: "belowEditor" },
  );
  ui.setWidget(PROBE, undefined);
  if (!base) return; // Keep native or third-party footers on unknown layouts.
  const footer = base;
  ui.setFooter((tui, theme, footerData) => {
    const readBranch = () => footerData.getGitBranch();
    chrome.readBranch = readBranch;
    return {
      render(width) {
        if (welcomeVisible()) return [];
        const lines = footer.render(Math.max(width, 160));
        const fullscreen = tui.mode === "fullscreen";
        const moved = fullscreen && chrome.hasProjectHeader?.() === true;
        const gutter =
          fullscreen && hasSessionGutter(width) ? SESSION_GUTTER : 0;
        const available = width - 2 * gutter;
        let model: string | undefined;
        const metrics =
          lines[1] === undefined
            ? []
            : formatFooterStats(
                lines[1],
                width,
                theme,
                moved
                  ? (value) => {
                      model = value;
                    }
                  : undefined,
              );
        const rows = lines.flatMap((line, index) => {
          if (index === 1)
            return moved
              ? metrics.map((row) => centerWelcomeLine(row, width))
              : metrics;
          if (moved && index === 0)
            return sessionFooterContext(theme, available, agent, model).map(
              (row) => centerWelcomeLine(row, width),
            );
          return [
            " ".repeat(gutter) +
              truncateToWidth(line, available, theme.fg("dim", "...")),
          ];
        });
        const versions = chrome.compactWelcomeVersions?.();
        return versions
          ? [
              ...rows,
              welcomeVersionRow(theme, versions.harmony, versions.pi, width),
            ]
          : rows;
      },
      invalidate: () => footer.invalidate(),
      dispose() {
        if (chrome.readBranch === readBranch) chrome.readBranch = undefined;
      },
    };
  });
}
