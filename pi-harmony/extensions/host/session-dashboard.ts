import { homedir } from "node:os";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import {
  recordLibraryOpen,
  recordLibraryTitle,
} from "../../src/sessions/library.ts";
import { registerCrossProjectOpen } from "../../src/sessions/open.ts";
import {
  createSessionDashboard,
  SESSION_USAGE,
  type RestoreArchive,
} from "../../src/sessions/dashboard.ts";
import { createOrphanCommands } from "../../src/sessions/children/orphan-commands.ts";
import { createFamilyCommands } from "../../src/sessions/families/commands.ts";
import {
  installSessionCommand,
  markSessionCommand,
} from "../../src/tui/host/session-command.ts";
import { notifyOperator } from "../../src/tui/host/operator.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

export async function registerSessionDashboard(
  pi: ExtensionAPI,
  restoreArchive?: RestoreArchive,
): Promise<CommandRoute[]> {
  if (process.platform !== "linux" || !hasHarmonyLauncherPresentation())
    return [];
  const bridge = await installSessionCommand();
  const home = homedir();
  const dashboard = createSessionDashboard(
    home,
    registerCrossProjectOpen(pi),
    restoreArchive,
  );
  pi.registerCommand("session", {
    description: "Browse and manage saved sessions",
    handler: markSessionCommand(dashboard.command),
  });
  const families = createFamilyCommands();
  const orphans = createOrphanCommands();
  let pendingOpen:
    | {
        owner: ExtensionContext["sessionManager"];
        id: string;
        file: string | undefined;
        at: number;
      }
    | undefined;
  async function flushOpen(ctx: ExtensionContext): Promise<void> {
    const pending = pendingOpen;
    if (!pending) return;
    const current = () =>
      pendingOpen === pending &&
      pending.owner === ctx.sessionManager &&
      pending.id === pending.owner.getSessionId() &&
      pending.file === pending.owner.getSessionFile();
    if (
      current() &&
      (await recordLibraryOpen(home, ctx, pending.at, current).catch(
        () => false,
      )) &&
      current()
    ) {
      pendingOpen = undefined;
    }
  }
  pi.on("session_start", async ({ reason }, ctx) => {
    pendingOpen = undefined;
    families.reset();
    orphans.reset();
    dashboard.onSessionStart(ctx, bridge);
    if (!bridge && ctx.mode === "tui" && ctx.hasUI) {
      notifyOperator(
        ctx.ui,
        "Pi keeps its native /session command. Use /harmony sessions manage to browse saved sessions.",
        "info",
      );
    }
    if (ctx.mode === "tui" && reason !== "reload") {
      const owner = ctx.sessionManager;
      pendingOpen = {
        owner,
        id: owner.getSessionId(),
        file: owner.getSessionFile(),
        at: Date.now(),
      };
      await flushOpen(ctx);
      await recordLibraryTitle(home, ctx).catch(() => {});
    }
  });
  pi.on("session_info_changed", (_event, ctx) => {
    if (ctx.mode === "tui") void recordLibraryTitle(home, ctx).catch(() => {});
  });
  // Pi has only reserved a filename on a fresh start; a turn persists the
  // journal first. Retain the original opening time in memory until then.
  pi.on("agent_end", (_event, ctx) => flushOpen(ctx));
  pi.on("session_shutdown", async (_event, ctx) => {
    families.reset();
    orphans.reset();
    dashboard.onSessionShutdown();
    await flushOpen(ctx);
    pendingOpen = undefined;
  });
  // Only malformed or ambiguous operator inputs can reach normal prompt
  // hooks; never let those fall through to model requests in Harmony.
  pi.on("input", ({ text, source }, ctx) => {
    if (source === "extension" || !/^\s*\/session(?:\s|$)/u.test(text)) return;
    try {
      if (ctx.hasUI) notifyOperator(ctx.ui, SESSION_USAGE, "info");
    } catch {
      /* A failed notice must not turn a reserved command into a model prompt. */
    }
    return { action: "handled" };
  });
  const routes = [...families.routes, ...orphans.routes];
  if (!bridge)
    routes.unshift({
      group: "sessions",
      action: "manage",
      description: "Browse saved Harmony sessions.",
      run: (ctx) => dashboard.command("", ctx),
    });
  return routes;
}
