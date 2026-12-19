import { homedir } from "node:os";
import { basename } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import {
  centerWelcomeLine,
  welcomeGeometry,
  welcomeVersionRow,
} from "../../src/tui/components/welcome.ts";
import { welcomeBannerHeight } from "../../src/tui/components/welcome-wordmark.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import {
  harmonyWelcomeVersion,
  startupHost,
} from "../../src/tui/host/startup.ts";
import type { SessionChromeHost } from "../../src/tui/host/welcome-banner.ts";
import { WelcomeEditor } from "../../src/tui/host/welcome-editor.ts";
import {
  approvalPreferences,
  observePreferences,
} from "../../src/preferences/operator.ts";

const SPACER = "harmony.welcome-spacer";
const POLICY = "harmony.welcome-policy";

export function registerHarmonyWelcome(
  pi: ExtensionAPI,
  chrome: SessionChromeHost,
): () => boolean {
  if (!hasHarmonyLauncherPresentation()) return () => false;
  let surface: TUI | undefined;
  let editor: WelcomeEditor | undefined;
  let installed: ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
  let active = false;
  let versions: { harmony: string; pi?: string } | undefined;
  const visible = () =>
    Boolean(
      active &&
      surface?.mode === "fullscreen" &&
      welcomeGeometry(surface.terminal.columns, surface.terminal.rows),
    );
  chrome.compactWelcomeVersions = () =>
    active && surface?.mode === "fullscreen" && !visible()
      ? versions
      : undefined;

  observePreferences(pi, () => {
    if (visible()) surface?.requestRender();
  });
  pi.on("session_start", async ({ reason }, ctx) => {
    if (
      ctx.mode !== "tui" ||
      reason === "resume" ||
      reason === "fork" ||
      pi.getSettings().quietStartup === true ||
      process.argv.slice(2).includes("--verbose") ||
      ctx.ui.getEditorComponent() ||
      ctx.sessionManager
        .getBranch()
        .some(
          (entry) =>
            entry.type === "message" ||
            entry.type === "branch_summary" ||
            entry.type === "compaction" ||
            entry.type === "custom_message",
        )
    )
      return;
    const [host, harmonyVersion] = await Promise.all([
      startupHost(),
      harmonyWelcomeVersion(),
    ]);
    const key = host?.keys.getKeys("app.tools.expand").join("/");
    const command =
      "/ commands · @ reference · $ attach" +
      (key ? " · " + key + " help" : "");
    const home = homedir();
    const path = ctx.cwd === home ? "~" : basename(ctx.cwd) || ctx.cwd;
    ctx.ui.setWidget(
      SPACER,
      (tui, theme) => {
        surface = tui;
        return {
          render(columns) {
            if (!visible() || !welcomeGeometry(columns, tui.terminal.rows))
              return [];
            const free = Math.max(
              0,
              tui.terminal.rows -
                (editor?.decorationRows || 6) -
                welcomeBannerHeight(columns, tui.terminal.rows) -
                3,
            );
            const padding = Math.min(7, Math.floor(free / 4));
            // Expanded details get more room without moving the fixed logo.
            const spacer = Array.from(
              {
                length: Math.max(
                  0,
                  padding - (ctx.ui.getToolsExpanded() ? 5 : 0),
                ),
              },
              () => "",
            );
            return [
              ...spacer,
              welcomeVersionRow(theme, harmonyVersion, host?.version, columns),
            ];
          },
          invalidate() {},
        };
      },
      { placement: "belowEditor" },
    );
    if (surface?.mode !== "fullscreen") {
      ctx.ui.setWidget(SPACER, undefined);
      return;
    }
    versions = { harmony: harmonyVersion, pi: host?.version };
    active = true;
    ctx.ui.setWidget(
      POLICY,
      (_tui, theme) => ({
        render(columns) {
          const layout =
            visible() && welcomeGeometry(columns, _tui.terminal.rows);
          if (!layout || approvalPreferences(ctx).mode !== "permissive")
            return [];
          return [
            centerWelcomeLine(
              theme.fg(
                "dim",
                "Permissive mode · Workspace rules and mandatory approvals still apply.",
              ),
              columns,
            ),
            "",
          ];
        },
        invalidate() {},
      }),
      { placement: "aboveEditor" },
    );
    installed = (tui, editorTheme, keys) => {
      editor = new WelcomeEditor(
        tui,
        editorTheme,
        keys,
        tui,
        ctx.ui.theme,
        () => ({
          agent: process.env.HARMONY_PRIMARY_AGENT || "Harmony",
          model: ctx.model?.id ?? "No model selected",
          path,
          shortcuts: command,
        }),
        visible,
      );
      return editor;
    };
    ctx.ui.setEditorComponent(installed);
  });
  const leave = (ctx: ExtensionContext) => {
    if (!active) return;
    active = false;
    ctx.ui.setWidget(SPACER, undefined);
    ctx.ui.setWidget(POLICY, undefined);
    if (installed && ctx.ui.getEditorComponent() === installed)
      ctx.ui.setEditorComponent(undefined);
    installed = undefined;
    surface = undefined;
    editor = undefined;
  };
  pi.on("before_agent_start", (_event, ctx) => {
    leave(ctx);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "bashExecution") leave(ctx);
  });
  pi.on("session_shutdown", () => {
    active = false;
    versions = undefined;
    surface = undefined;
    editor = undefined;
    installed = undefined;
  });
  return visible;
}
