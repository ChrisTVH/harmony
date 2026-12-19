import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { nativeMcpAside } from "./mcp.ts";
import {
  bindAsideSource,
  readAsideSources,
  type AsideSnapshot,
} from "./sources.ts";
import { hasHarmonyLauncherPresentation } from "../host/launch.ts";

export type { AsideSection, AsideSnapshot } from "./sources.ts";

/** Register per-session lifecycle tracking. Rendering reads bounded, local summaries only. */
export function createAsideData(pi: ExtensionAPI): {
  read: (ctx: ExtensionContext) => AsideSnapshot;
  ready: Promise<void>;
} {
  if (
    !hasHarmonyLauncherPresentation() ||
    process.env.HARMONY_MCP_ONLY === "1"
  ) {
    return { read: () => [], ready: Promise.resolve() };
  }
  let observed: Awaited<ReturnType<typeof nativeMcpAside>>;
  const ready = nativeMcpAside().then((value) => {
    observed = value;
  });
  let active:
    | { manager: ExtensionContext["sessionManager"]; id: string; cwd: string }
    | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const current = {
      manager: ctx.sessionManager,
      id: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
    };
    active = current;
    // A live /reload may reuse an observer installed by the previous extension.
    if (observed && observed.get(current.manager)?.id !== current.id) {
      observed.set(current.manager, {
        id: current.id,
        servers: new Map(),
        overflow: 0,
      });
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    observed?.delete(ctx.sessionManager);
    if (active?.manager === ctx.sessionManager) active = undefined;
  });
  bindAsideSource(pi, "MCP", (ctx) => {
    const snapshot = observed?.get(ctx.sessionManager);
    if (!snapshot || snapshot.id !== active?.id) return [];
    const count = snapshot.servers.size + snapshot.overflow;
    if (!count) return [];
    const names = [...new Set(snapshot.servers.values())].sort().slice(0, 4);
    return [count + " connected", ...names];
  });
  return {
    read: (ctx) =>
      active?.manager === ctx.sessionManager &&
      active.id === ctx.sessionManager.getSessionId() &&
      active.cwd === ctx.cwd
        ? readAsideSources(pi, ctx)
        : [],
    ready,
  };
}
