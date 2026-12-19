import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  TUI,
  TuiAltScreen,
  TuiInputListenerResult,
} from "@earendil-works/pi-tui";
import {
  ASIDE_WIDTH,
  asideFits,
  renderAsideFrame,
  type AsideCardState,
  type AsideFrame,
  type AsideRows,
} from "../../src/tui/aside/render.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";
import { bindMainPaneOverlays } from "../../src/tui/host/main-pane-overlays.ts";
import {
  nativeLayoutRoot,
  registerLayoutLayer,
} from "../../src/tui/host/layout-roots.ts";
import { replaceMethod } from "../../src/tui/host/presentation-binding.ts";
import { notifyOperator, selectOption } from "../../src/tui/host/operator.ts";
import type { CommandRoute } from "../../src/commands/router.ts";
import { interact } from "../../src/interaction/lifecycle.ts";

const ESC = "\x1b";
const SGR_MOUSE_PRESS = new RegExp(
  String.raw`^${ESC}\[<(\d{1,3});(\d{1,5});(\d{1,5})M$`,
  "u",
);

const PROBE = "harmony.internal.aside-layout";
type Runtime = Pick<
  typeof import("@earendil-works/pi-tui"),
  "HStack" | "VStack" | "ScrollView" | "TuiAltScreen"
>;
type Cleanup = () => void;
type Visibility = (ctx: ExtensionContext, eligible: boolean) => void;
type AsideAdapter = {
  dispose: Cleanup;
  repaint: Cleanup;
  choose: (ctx: ExtensionContext) => Promise<void>;
};
const emptyFrame: AsideFrame = { lines: [], headings: new Map() };
const POINTER_PULSE_MS = 180;

type NativeInput = {
  handleViewportInput(data: string): TuiInputListenerResult | undefined;
};
/** Observe motion already provided by Pi's native fullscreen mode. Do not
 * change terminal mouse reporting or consume the renderer's input. */
function observePointer(
  surface: TuiAltScreen,
  motion: (x?: number, y?: number) => void,
): Cleanup {
  const host = surface as unknown as NativeInput;
  const original = host.handleViewportInput;
  if (typeof original !== "function") return () => {};
  return (
    replaceMethod(
      host,
      "handleViewportInput",
      function (this: NativeInput, data) {
        const result = original.call(this, data);
        try {
          if (data === ESC + "[O")
            motion(); // Terminal focus left.
          else {
            const event = SGR_MOUSE_PRESS.exec(data);
            if (
              event &&
              (Number(event[1]) & 32) !== 0 &&
              (Number(event[1]) & 64) === 0
            ) {
              if (Number(event[1]) === 35)
                motion(Number(event[2]) - 1, Number(event[3]) - 1);
              else motion(); // Drag or modifier: do not animate.
            }
          }
        } catch {
          /* Optional pointer feedback never affects Pi input. */
        }
        return result;
      },
    ) ?? (() => {})
  );
}

async function nativeRuntime(): Promise<Runtime | undefined> {
  try {
    const cli = realpathSync(process.argv[1]!);
    const manifest = JSON.parse(
      readFileSync(join(dirname(dirname(cli)), "package.json"), "utf8"),
    );
    if (
      manifest.name !== "@earendil-works/pi-coding-agent" ||
      manifest.version !== "1.10.0"
    )
      return;
    const dependency = createRequire(cli).resolve("@earendil-works/pi-tui");
    return (await import(pathToFileURL(dependency).href)) as Runtime;
  } catch {
    return;
  }
}

function rootOf(surface: TuiAltScreen): unknown {
  return Reflect.get(surface, "layoutRoot"); // Pi exposes a live renderer reference through a Proxy.
}

/** Bind only Pi 1.10.0's own transcript and fixed dock. Let native layout
 * compute cursor, mouse and image geometry at the new chat width. */
function attachAside(
  runtime: Runtime,
  observed: TUI,
  ctx: ExtensionContext,
  read: () => AsideRows,
  enabled: () => boolean,
  onVisibility?: Visibility,
): AsideAdapter | undefined {
  const parts = [...observed.children];
  if (parts.length !== 7) return;
  const prototype = runtime.TuiAltScreen.prototype;
  const original = prototype.setLayoutRoot;
  let current: TuiAltScreen | undefined;
  let wrapper: Component | undefined;
  let native: Component | undefined;
  const collapsed = new Set<string>();
  let frame = emptyFrame;
  let frameColumns = 0;
  let frameRows = 0;
  let panelVisible = false;
  let clearPointer: Cleanup = () => {};
  let clearHover: (paint?: boolean) => void = () => {};
  const blocked = (surface: TuiAltScreen) =>
    surface.hasOverlay() ||
    surface.getFocusedComponent()?.capturesViewportInput === true;
  let signature = "";
  let disposed = false;
  let eligible = false;
  let reported = false;
  let scheduled = false;
  const report = (value: boolean) => {
    eligible = value;
    if (!onVisibility || scheduled || eligible === reported) return;
    scheduled = true;
    // Hooks may schedule async work, but must never run inside Pi's paint.
    queueMicrotask(() => {
      scheduled = false;
      if (disposed || reported === eligible) return;
      reported = eligible;
      try {
        onVisibility(ctx, reported);
      } catch {
        /* The state source is optional. */
      }
    });
  };
  const snapshot = (columns: number, rows: number): AsideRows => {
    let visible = false;
    try {
      visible = asideFits(columns, rows) && enabled();
    } catch {
      /* Unknown preference stays hidden. */
    }
    report(visible);
    if (!visible) return [];
    try {
      return read().filter((section) => section.rows.length > 0);
    } catch {
      return [];
    }
  };
  const matches = (surface: TuiAltScreen, root: Component): boolean => {
    const base = nativeLayoutRoot(root);
    if (!(base instanceof runtime.VStack)) return false;
    const [scroll, dock] = base.children;
    if (
      !(scroll instanceof runtime.ScrollView) ||
      !(dock instanceof runtime.VStack) ||
      base.children.length !== 2 ||
      scroll.children.length !== 1 ||
      scroll.children[0] !== parts[0] ||
      dock.children.length !== parts.length - 1
    )
      return false;
    return (
      parts.every(
        (part, index) =>
          surface.children[index] === part &&
          (index === 0 || dock.children[index - 1] === part),
      ) && surface.children.length === parts.length
    );
  };
  if (observed instanceof runtime.TuiAltScreen) {
    const root = rootOf(observed);
    if (!root || !matches(observed, root as Component)) return;
  }
  const restore = replaceMethod(
    prototype,
    "setLayoutRoot",
    function (this: TuiAltScreen, root: Component | undefined) {
      if (disposed) return original.call(this, root);
      if (!root || !matches(this, root)) {
        if (this === current) {
          clearPointer();
          frame = emptyFrame;
          current = undefined;
          panelVisible = false;
          wrapper = undefined;
          native = undefined;
          report(false);
        }
        return original.call(this, root);
      }
      if (this === current && native === root && rootOf(this) === wrapper)
        return;
      clearPointer();
      frame = emptyFrame;
      panelVisible = false;
      return mountAside(this, root);
    },
  );
  function mountAside(surface: TuiAltScreen, root: Component): void {
    let sections: AsideRows = [];
    let height = 0;
    let hover: AsideCardState["hover"];
    let pointer: { row: number; label: string } | undefined;
    let pulse: ReturnType<typeof setTimeout> | undefined;
    let pressed: { row: number; label: string } | undefined;
    const mounted = () =>
      current === surface &&
      rootOf(surface) === wrapper &&
      eligible &&
      frameColumns === surface.terminal.columns &&
      frameRows === surface.terminal.rows;
    const clear = (paint = true) => {
      if (pulse !== undefined) clearTimeout(pulse);
      pulse = undefined;
      pointer = undefined;
      if (!hover) return;
      hover = undefined;
      if (paint && mounted()) surface.requestRender();
    };
    const unobserve = observePointer(surface, (x, y) => {
      const label =
        x !== undefined &&
        y !== undefined &&
        mounted() &&
        !blocked(surface) &&
        x >= frameColumns - ASIDE_WIDTH &&
        x < frameColumns
          ? frame.headings.get(y)
          : undefined;
      if (!label || y === undefined) {
        clear();
        return;
      }
      if (pointer?.label === label && pointer.row === y) return;
      clear(false);
      pointer = { row: y, label };
      hover = { label, pulse: true };
      surface.requestRender();
      pulse = setTimeout(() => {
        pulse = undefined;
        if (!mounted() || blocked(surface)) {
          clear(false);
          return;
        }
        if (hover?.label !== label) return;
        hover = undefined;
        surface.requestRender();
      }, POINTER_PULSE_MS);
      pulse.unref();
    });
    clearHover = clear;
    clearPointer = () => {
      unobserve();
      clear(false);
      pressed = undefined;
    };
    const panel: Component = {
      render(width) {
        // Pi keeps its original press target through a resize. A release at
        // the old screen coordinate must not operate on the new layout.
        if (
          blocked(surface) ||
          frameColumns !== surface.terminal.columns ||
          frameRows !== surface.terminal.rows
        ) {
          pressed = undefined;
          clear(false);
        }
        frameColumns = surface.terminal.columns;
        frameRows = surface.terminal.rows;
        frame = renderAsideFrame(ctx.ui.theme, width, height, sections, {
          collapsed,
          ...(hover ? { hover } : {}),
        });
        if (pressed && frame.headings.get(pressed.row) !== pressed.label)
          pressed = undefined;
        if (pointer && frame.headings.get(pointer.row) !== pointer.label) {
          const animated = Boolean(hover);
          clear(false);
          if (animated)
            frame = renderAsideFrame(ctx.ui.theme, width, height, sections, {
              collapsed,
            });
        }
        return frame.lines;
      },
      handleMouse(event) {
        if (
          !mounted() ||
          blocked(surface) ||
          event.button !== "left" ||
          event.shift ||
          event.alt ||
          event.ctrl
        )
          return;
        const label = frame.headings.get(event.y);
        if (event.type === "press") {
          pressed = label ? { row: event.y, label } : undefined;
          return label ? { handled: true, render: false } : undefined;
        }
        if (event.type === "drag") {
          pressed = undefined;
          return;
        }
        if (event.type !== "click") return;
        const prior = pressed;
        pressed = undefined;
        if (!label || prior?.label !== label || prior.row !== event.y) return;
        const target = pointer;
        clear(false);
        pointer = target;
        if (collapsed.has(label)) collapsed.delete(label);
        else collapsed.add(label);
        return { handled: true };
      },
      invalidate() {},
    };
    const decorated = new runtime.HStack([
      { component: root, basis: 0, grow: 1, minSize: 1 },
      {
        component: panel,
        basis: ASIDE_WIDTH,
        shrink: 0,
        visible(viewport) {
          const columns = Math.min(viewport.width, surface.terminal.columns);
          height = Math.min(viewport.height, surface.terminal.rows);
          sections = snapshot(columns, height);
          signature = JSON.stringify(sections);
          panelVisible = sections.length > 0;
          if (!panelVisible) {
            clear(false);
            pressed = undefined;
            frame = emptyFrame;
          }
          return panelVisible;
        },
      },
    ]);
    registerLayoutLayer(decorated, root);
    current = surface;
    native = root;
    wrapper = decorated;
    return original.call(surface, decorated);
  }
  if (!restore) return;
  const restoreOverlays = bindMainPaneOverlays(prototype, (surface) =>
    !disposed &&
    surface === current &&
    rootOf(surface) === wrapper &&
    panelVisible
      ? ASIDE_WIDTH
      : 0,
  );
  if (observed instanceof runtime.TuiAltScreen)
    observed.setLayoutRoot(rootOf(observed) as Component);
  // Cached feature summaries can change without an input or model event.
  // Compare only in a wide viewport; do not issue an otherwise idle paint.
  const ticker = setInterval(() => {
    if (!current || rootOf(current) !== wrapper) return;
    const { columns, rows } = current.terminal;
    if (!asideFits(columns, rows)) {
      clearHover(false);
      frame = emptyFrame;
      report(false);
      return;
    }
    const next = JSON.stringify(snapshot(columns, rows));
    if (next !== signature) {
      signature = next;
      current.requestRender();
    }
  }, 1000);
  ticker.unref();
  return {
    repaint: () => current?.requestRender(),
    async choose(operator) {
      const surface = current;
      const id = ctx.sessionManager.getSessionId();
      const valid = () =>
        !disposed &&
        surface &&
        current === surface &&
        rootOf(surface) === wrapper &&
        eligible &&
        operator.sessionManager === ctx.sessionManager &&
        operator.sessionManager.getSessionId() === id &&
        operator.cwd === ctx.cwd &&
        frameColumns === surface.terminal.columns &&
        frameRows === surface.terminal.rows;
      if (!valid() || !surface || blocked(surface) || !frame.headings.size) {
        notifyOperator(
          operator.ui,
          "The sidebar has no visible cards.",
          "info",
        );
        return;
      }
      const options = new Map(
        [...frame.headings.values()].map((label) => [
          (collapsed.has(label) ? "▸ " : "▾ ") + label,
          label,
        ]),
      );
      clearHover();
      try {
        const choice = await interact(operator, operator.signal, (signal) =>
          selectOption(operator.ui, "Sidebar cards", [...options.keys()], {
            signal,
          }),
        );
        const label = choice ? options.get(choice) : undefined;
        if (!label || !valid() || ![...frame.headings.values()].includes(label))
          return;
        if (collapsed.has(label)) collapsed.delete(label);
        else collapsed.add(label);
        surface.requestRender();
      } catch {
        /* A closing panel or another dialog leaves card state unchanged. */
      }
    },
    dispose() {
      disposed = true;
      if (reported) {
        reported = false;
        try {
          onVisibility?.(ctx, false);
        } catch {
          /* Best-effort optional state cleanup. */
        }
      }
      clearInterval(ticker);
      clearPointer();
      frame = emptyFrame;
      restoreOverlays?.();
      restore();
      if (current && native && rootOf(current) === wrapper)
        original.call(current, native);
      current = undefined;
      wrapper = undefined;
      native = undefined;
    },
  };
}

export function registerHarmonyAside(
  pi: ExtensionAPI,
  readSnapshot: (ctx: ExtensionContext) => AsideRows,
  enabled: (ctx: ExtensionContext) => boolean,
  onVisibility?: Visibility,
): { repaint: Cleanup; routes: CommandRoute[] } {
  if (!hasHarmonyLauncherPresentation() || process.env.HARMONY_MCP_ONLY === "1")
    return { repaint: () => {}, routes: [] };
  let host: Promise<Runtime | undefined> | undefined;
  let active: ReturnType<typeof attachAside>;
  let generation = 0;
  const release = () => {
    generation++;
    active?.dispose();
    active = undefined;
  };
  pi.on("session_start", async (_event, ctx) => {
    release();
    if (ctx.mode !== "tui") return;
    const started = generation;
    const runtime = await (host ??= nativeRuntime());
    if (!runtime || generation !== started) return;
    let tui: TUI | undefined;
    ctx.ui.setWidget(PROBE, (surface) => {
      tui = surface;
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget(PROBE, undefined);
    if (tui)
      active = attachAside(
        runtime,
        tui,
        ctx,
        () => readSnapshot(ctx),
        () => enabled(ctx),
        onVisibility,
      );
  });
  pi.on("session_shutdown", release);
  return {
    repaint: () => active?.repaint(),
    routes: [
      {
        group: "sidebar",
        action: "cards",
        description: "Expand or collapse a visible sidebar card.",
        menu: () => ({ label: "Sidebar cards", directGroup: true }),
        async run(ctx) {
          if (ctx.mode !== "tui") return;
          if (active) await active.choose(ctx);
          else
            notifyOperator(ctx.ui, "The sidebar has no visible cards.", "info");
        },
      },
    ],
  };
}
