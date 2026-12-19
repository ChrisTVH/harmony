import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { startupProgressLine } from "../components/startup-progress.ts";
import { hasHarmonyLauncherPresentation } from "./launch.ts";
import { replaceMethod } from "./presentation-binding.ts";

type Component = { render(width: number): string[] };
type SessionTransition = (...args: unknown[]) => Promise<unknown>;
const sessionTransitions = [
  "newSession",
  "switchSession",
  "fork",
  "importFromJsonl",
] as const;
type SessionRuntime = Partial<
  Record<(typeof sessionTransitions)[number], SessionTransition>
>;
type StartupHost = {
  init(): Promise<void>;
  runtimeHost?: SessionRuntime;
  headerContainer?: Component;
  builtInHeader?: Component;
  footer?: Component;
  ui?: { requestRender(): void; hasOverlay?(): boolean };
  extensionDialogs?: readonly unknown[];
  activeSelectorToken?: object;
  customHeader?: Component;
  customFooter?: Component;
};
const installed = Symbol.for("harmony.tui.startupPresentation");
const PROGRESS_DELAY_MS = 200;
const PROGRESS_FRAME_MS = 90;

const mounted = new WeakSet<SessionRuntime>();
const painting = new WeakMap<
  StartupHost,
  { depth: number; finish: () => void }
>();

/** Leave input, dialogs and diagnostics live while Pi binds the extensions.
 * Suppress only native chrome and offer a delayed, non-interactive progress row. */
function beginPresentation(host: StartupHost, label?: string): () => void {
  let state = painting.get(host);
  if (!state) {
    const { headerContainer, footer } = host;
    if (!headerContainer || !footer) return () => {};
    const renderHeader = headerContainer.render;
    let frame: number | undefined;
    let animation: ReturnType<typeof setInterval> | undefined;
    const repaint = () => {
      try {
        host.ui?.requestRender();
      } catch {
        /* The UI may already be stopped. */
      }
    };
    const canShowProgress = () =>
      host.extensionDialogs?.length === 0 &&
      host.ui?.hasOverlay?.() === false &&
      !host.activeSelectorToken &&
      !host.customHeader &&
      !host.customFooter;
    const restoreHeader = replaceMethod(headerContainer, "render", (width) => {
      // Pi creates its built-in header after starting and temporarily
      // reattaches it while replacing an existing session.
      const restore =
        host.builtInHeader &&
        replaceMethod(host.builtInHeader, "render", () => []);
      try {
        const rows = renderHeader.call(headerContainer, width);
        if (frame === undefined || !canShowProgress()) return rows;
        const progress = startupProgressLine(width, frame, label);
        return progress ? [...rows, progress] : rows;
      } finally {
        restore?.();
      }
    });
    if (!restoreHeader) return () => {};
    const restoreFooter = replaceMethod(footer, "render", () => []);
    if (!restoreFooter) {
      restoreHeader();
      return () => {};
    }
    const delay = setTimeout(() => {
      frame = 0;
      if (canShowProgress()) repaint();
      animation = setInterval(() => {
        if (!canShowProgress()) return;
        frame = (frame ?? 0) + 1;
        repaint();
      }, PROGRESS_FRAME_MS);
      animation.unref();
    }, PROGRESS_DELAY_MS);
    delay.unref();
    state = {
      depth: 0,
      finish() {
        clearTimeout(delay);
        clearInterval(animation);
        restoreFooter();
        restoreHeader();
        repaint();
      },
    };
    painting.set(host, state);
  }
  const active = state;
  active.depth++;
  return () => {
    if (--active.depth !== 0) return;
    painting.delete(host);
    active.finish();
  };
}

function bindSessionTransitions(host: StartupHost): void {
  const runtime = host.runtimeHost;
  if (!runtime || mounted.has(runtime)) return;
  mounted.add(runtime);
  for (const key of sessionTransitions) {
    const original = runtime[key];
    if (typeof original !== "function") continue;
    replaceMethod(
      runtime,
      key,
      async function (this: SessionRuntime, ...args: unknown[]) {
        const finish = beginPresentation(host, "Cambiando de sesión…");
        try {
          return await original.apply(this, args);
        } finally {
          finish();
        }
      },
    );
  }
}

export function bindStartupPresentation(
  prototype: StartupHost,
): (() => void) | undefined {
  const previous = prototype.init;
  if (typeof previous !== "function" || installed in previous) return;
  async function init(this: StartupHost): Promise<void> {
    const finish = beginPresentation(this);
    try {
      await previous.call(this);
      bindSessionTransitions(this);
    } finally {
      finish();
    }
  }
  Object.defineProperty(init, installed, { value: true });
  return replaceMethod(prototype, "init", init);
}

/** Only the tested native Pi layout opts in. Plain Pi and unknown hosts are untouched. */
export async function installStartupPresentation(
  entry = process.argv[1],
): Promise<void> {
  if (!entry || !hasHarmonyLauncherPresentation()) return;
  try {
    const dist = dirname(realpathSync(entry));
    const pkg = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      pkg.version !== "1.10.0"
    )
      return;
    const { InteractiveMode } = (await import(
      pathToFileURL(join(dist, "modes/interactive/interactive-mode.js")).href
    )) as {
      InteractiveMode?: { prototype: StartupHost };
    };
    if (InteractiveMode?.prototype)
      bindStartupPresentation(InteractiveMode.prototype);
  } catch {
    // Unknown installation: keep Pi's native startup.
  }
}
