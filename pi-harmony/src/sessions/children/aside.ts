import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  delegationWorkspace,
  sameWorkspace,
  type DelegationWorkspace,
} from "../../agents/delegation/workspace.ts";
import { hasHarmonyLauncherPresentation } from "../../tui/host/launch.ts";
import {
  asideLine,
  bindAsideSource,
  observeAsideVisibility,
} from "../../tui/aside/sources.ts";
import { childAsideActivity, type PyramidActivity } from "./aside-activity.ts";
import { listChildSessions, type ChildInspectorContext } from "./inspect.ts";
import { hasChildMarker } from "./rounds.ts";

/** Avoid reading and serializing the parent journal when the branch cannot contain a saved child. */
export async function savedChildCount(
  ctx: ChildInspectorContext,
  home: string,
): Promise<number> {
  return hasChildMarker(ctx) ? (await listChildSessions(ctx, home)).length : 0;
}

const REFRESH_MS = 6_000;
const REVERIFY_MS = 30_000;
const MAX_ROWS = 8;
const PHASE = {
  awaiting_approval: "Review",
  running: "Running",
  report_ready: "Ready",
  report_staged: "Delivering",
  reported: "Done",
  cancelled: "Stopped",
  failed: "Failed",
};
const WORKER = {
  review: "Review",
  running: "Running",
  ready: "Ready",
  done: "Done",
  stopped: "Stopped",
  failed: "Failed",
};

function nodeLine(
  prefix: string,
  name: string,
  phase: string,
  fallback: string,
): string {
  const available = 29 - visibleWidth(prefix + " · " + phase);
  return (
    prefix +
    truncateToWidth(asideLine(name) || fallback, available, "…") +
    " · " +
    phase
  );
}

export function childAsideRows(
  saved: number,
  running: boolean,
  pyramid: readonly PyramidActivity[],
): string[] {
  const rows: string[] = [];
  if (saved || running) {
    rows.push(
      [
        saved === 64 ? "64 saved shown" : saved ? saved + " saved" : "",
        running ? "1 running" : "",
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }
  if (!pyramid.length) return rows;
  rows.push("Pyramidal");
  let shown = 0;
  const chosen: PyramidActivity[] = [];
  let remaining = MAX_ROWS - rows.length;
  for (const node of pyramid) {
    const cost = node.descendant ? 2 : 1;
    const reserve = shown + 1 < pyramid.length ? 1 : 0;
    if (remaining < cost + reserve) break;
    chosen.push(node);
    remaining -= cost;
    shown++;
  }
  for (const [index, node] of chosen.entries()) {
    const last = index + 1 === chosen.length && shown === pyramid.length;
    rows.push(
      nodeLine(last ? "└─ " : "├─ ", node.name, PHASE[node.phase], "Primary"),
    );
    if (node.descendant)
      rows.push(
        nodeLine(
          (last ? "   " : "│  ") + "└─ ",
          node.descendant.name,
          WORKER[node.descendant.phase],
          "Secondary",
        ),
      );
  }
  if (shown < pyramid.length)
    rows.push("└─ +" + (pyramid.length - shown) + " more");
  return rows;
}

type Owner = ExtensionContext["sessionManager"];
interface Visible {
  ctx: ExtensionContext;
  owner: Owner;
  session: string;
  cwd: string;
}
interface Cache {
  view: Visible;
  workspace: DelegationWorkspace;
  file: string | undefined;
  leaf: string | null;
  stamp: string;
  saved: number;
  checked: number;
}

async function journalStamp(path: string | undefined): Promise<string> {
  if (!path) return "-";
  try {
    const info = await lstat(path, { bigint: true });
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.uid !== BigInt(process.getuid?.() ?? -1) ||
      info.mode & 0o022n
    ) {
      throw new Error("Unsafe primary session.");
    }
    return [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join(
      ":",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "-";
    throw error;
  }
}

async function workspaceStillBound(
  scope: DelegationWorkspace,
): Promise<boolean> {
  try {
    const root = await lstat(scope.root, { bigint: true });
    const cwd =
      scope.root === scope.cwd
        ? root
        : await lstat(scope.cwd, { bigint: true });
    return (
      root.isDirectory() &&
      cwd.isDirectory() &&
      root.dev.toString() === scope.root_identity[0] &&
      root.ino.toString() === scope.root_identity[1] &&
      cwd.dev.toString() === scope.cwd_identity[0] &&
      cwd.ino.toString() === scope.cwd_identity[1]
    );
  } catch {
    return false;
  }
}

export function bindSecondarySessionsAside(pi: ExtensionAPI): void {
  if (
    process.platform !== "linux" ||
    !hasHarmonyLauncherPresentation() ||
    process.env.HARMONY_MCP_ONLY === "1"
  )
    return;
  const home = homedir();
  const launch = [
    "HARMONY_PRIMARY_AGENT",
    "HARMONY_READ_ROOT",
    "HARMONY_BIN",
    "HARMONY_PERMISSION_RULES",
    "HOME",
  ].map((key) => [key, process.env[key]] as const);
  const local = () =>
    homedir() === home &&
    launch.every(([key, value]) => process.env[key] === value);
  let visible: Visible | undefined;
  let cache: Cache | undefined;
  let proof: { view: Visible; workspace: DelegationWorkspace } | undefined;
  // Keep the original physical project fence across width and tree changes.
  let pin:
    | {
        owner: Owner;
        session: string;
        cwd: string;
        workspace: DelegationWorkspace;
        invalid: boolean;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: AbortController | undefined;
  let epoch = 0;
  let dirty = false;
  const same = (view: Visible, ctx: ExtensionContext) =>
    local() &&
    ctx.hasUI &&
    ctx.mode === "tui" &&
    ctx.sessionManager === view.owner &&
    view.owner.getSessionId() === view.session &&
    ctx.cwd === view.cwd;

  function schedule(delay: number): void {
    if (!visible) return;
    if (delay === 0) dirty = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void update();
    }, delay);
    timer.unref();
  }
  function clear(): void {
    epoch++;
    cache = undefined;
    proof = undefined;
    running?.abort();
    clearTimeout(timer);
    timer = undefined;
    dirty = false;
  }

  async function update(): Promise<void> {
    const view = visible;
    if (!view || running) return;
    const turn = epoch;
    const force = dirty;
    dirty = false;
    const controller = new AbortController();
    running = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(5000),
    ]);
    let scopeVerified = false;
    try {
      if (!same(view, view.ctx)) return;
      const manager = view.owner;
      const file = manager.getSessionFile();
      const leaf = manager.getLeafId();
      const live = () =>
        !signal.aborted &&
        epoch === turn &&
        visible === view &&
        same(view, view.ctx) &&
        manager.getSessionFile() === file &&
        manager.getLeafId() === leaf;
      const stamp = await journalStamp(file);
      if (!live()) return;
      const prior = cache;
      const previous =
        pin?.owner === view.owner &&
        pin.session === view.session &&
        pin.cwd === view.cwd
          ? pin
          : undefined;
      if (previous?.invalid) return;
      if (previous && !(await workspaceStillBound(previous.workspace))) {
        if (epoch === turn) {
          previous.invalid = true;
          clear();
        }
        return;
      }
      if (!live()) return;
      if (
        !force &&
        prior?.view === view &&
        prior.file === file &&
        prior.leaf === leaf &&
        prior.stamp === stamp &&
        performance.now() - prior.checked < REVERIFY_MS
      )
        return;
      if (
        prior &&
        (prior.stamp !== stamp || prior.file !== file || prior.leaf !== leaf)
      )
        cache = undefined;
      const workspace = await delegationWorkspace(view.cwd, signal);
      if (
        epoch !== turn ||
        visible !== view ||
        !same(view, view.ctx) ||
        signal.aborted
      )
        return;
      // The active assignment ledger follows a branch, not a single leaf. Pi
      // may append ordinary entries while a coordinator is still running.
      if (previous && !sameWorkspace(previous.workspace, workspace)) {
        previous.invalid = true;
        clear();
        return;
      }
      const bound = (pin = previous ?? {
        owner: view.owner,
        session: view.session,
        cwd: view.cwd,
        workspace,
        invalid: false,
      });
      proof = { view, workspace };
      scopeVerified = true;
      if (!live()) return;
      // Pi reserves a path before the first saved prompt; it is not a child-session inventory yet.
      const saved =
        file && leaf && stamp !== "-"
          ? await savedChildCount(view.ctx, home)
          : 0;
      if (!live() || (await journalStamp(file)) !== stamp) return;
      scopeVerified = false;
      const verified = await delegationWorkspace(view.cwd, signal);
      if (!sameWorkspace(workspace, verified)) {
        if (epoch === turn) {
          bound.invalid = true;
          clear();
        }
        return;
      }
      scopeVerified = true;
      if (live())
        cache = {
          view,
          workspace,
          file,
          leaf,
          stamp,
          saved,
          checked: performance.now(),
        };
    } catch {
      if (epoch === turn) {
        // A failed cwd/scope verification hides both sources. A concurrent
        // journal append only invalidates the saved count.
        cache = undefined;
        if (!scopeVerified || !same(view, view.ctx)) proof = undefined;
      }
    } finally {
      if (running === controller) running = undefined;
      if (visible) schedule(dirty ? 0 : REFRESH_MS);
    }
  }

  observeAsideVisibility(pi, (ctx, eligible) => {
    clear();
    visible =
      eligible && ctx.hasUI && ctx.mode === "tui" && isAbsolute(ctx.cwd)
        ? {
            ctx,
            owner: ctx.sessionManager,
            session: ctx.sessionManager.getSessionId(),
            cwd: ctx.cwd,
          }
        : undefined;
    schedule(0);
  });
  pi.on("session_shutdown", () => {
    visible = undefined;
    pin = undefined;
    clear();
  });
  pi.on("session_tree", () => {
    clear();
    schedule(0);
  });
  pi.on("agent_end", () => schedule(0));
  bindAsideSource(pi, "Secondary sessions", (ctx) => {
    const scoped = proof;
    if (
      !scoped ||
      scoped.view !== visible ||
      !same(scoped.view, ctx) ||
      scoped.workspace.cwd !== ctx.cwd
    )
      return [];
    const state = cache;
    const saved =
      state?.view === scoped.view &&
      state.file === ctx.sessionManager.getSessionFile() &&
      state.leaf === ctx.sessionManager.getLeafId()
        ? state.saved
        : 0;
    const { running, pyramid } = childAsideActivity(pi, ctx);
    return childAsideRows(saved, running, pyramid);
  });
}
