import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  HStack,
  isViewportTUI,
  VStack,
  type Component,
  type ScrollView,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  hasSessionGutter,
  SESSION_GUTTER,
  sessionTitle,
} from "../components/session-chrome.ts";
import { containsLayoutLayer, registerLayoutLayer } from "./layout-roots.ts";
import { welcomeGeometry } from "../components/welcome.ts";
import { welcomeBanner } from "../components/welcome-wordmark.ts";

export interface SessionChromeHost {
  readBranch?: () => string | null;
  hasProjectHeader?: () => boolean;
  compactWelcomeVersions?: () => { harmony: string; pi?: string } | undefined;
}

type Parent = Component & { children: Component[] };
const parent = (value: unknown): value is Parent =>
  Boolean(
    value &&
    typeof value === "object" &&
    "render" in value &&
    typeof value.render === "function" &&
    "children" in value &&
    Array.isArray(value.children),
  );

/** Only wrap Pi's recognized fullscreen transcript + dock root. Its original
 * ScrollView, focus, mouse routing and dock remain mounted below a fixed row. */
export function pinStartupBanner(
  tui: TUI,
  theme: Theme,
  visible: () => boolean,
  sessionActive: () => boolean,
  project: string,
  readBranch: () => string | null | undefined,
  compactIntro?: {
    visible: () => boolean;
    render: (columns: number) => string[];
  },
  readTitle?: () => string | undefined,
) {
  if (!isViewportTUI(tui)) return;
  const host = tui as typeof tui & { readonly layoutRoot?: unknown };
  const original = host.layoutRoot;
  if (!parent(original) || original.children.length !== 2) return;
  const [viewport, dock] = original.children;
  if (
    !parent(viewport) ||
    !("primary" in viewport) ||
    viewport.primary !== true ||
    viewport.children.length !== 1 ||
    !tui.children.includes(viewport.children[0]!) ||
    !parent(dock)
  )
    return;
  const banner: Component = {
    render: (columns) => welcomeBanner(theme, columns, tui.terminal.rows),
    invalidate() {},
  };
  const title: Component = {
    render: (columns) => [
      sessionTitle(theme, columns, project, readBranch(), readTitle?.()),
    ],
    invalidate() {},
  };
  const normal = () => sessionActive() && !visible();
  // Match the Pi dock by identity before rebuilding its layout. Reuse the
  // actual ScrollView and editor containers so Pi still owns focus and hit testing.
  const nativeDock = dock.children;
  const recognizedDock =
    nativeDock.length === 6 &&
    tui.children.length === 7 &&
    nativeDock.every((node, index) => node === tui.children[index + 1]);
  const inset = (component: Component) => {
    const gutter = (): Component => ({ render: () => [], invalidate() {} });
    const show = (size: { width: number }) => hasSessionGutter(size.width);
    return new HStack([
      { component: gutter(), basis: SESSION_GUTTER, shrink: 0, visible: show },
      { component, basis: 0, grow: 1, minSize: 1 },
      { component: gutter(), basis: SESSION_GUTTER, shrink: 0, visible: show },
    ]);
  };
  const insetDock = recognizedDock
    ? new VStack(
        nativeDock.map((component, index) => ({
          component:
            index === nativeDock.length - 1 ? component : inset(component),
          shrink: 1,
          minSize: index === 3 ? 3 : 0, // Keep Pi's editor minimum.
        })),
      )
    : undefined;
  const intro: Component | undefined = compactIntro && {
    render: compactIntro.render,
    invalidate() {},
  };
  const root = new VStack([
    {
      component: insetDock ? inset(title) : title,
      basis: 1,
      shrink: 0,
      visible: (size) => size.height >= 8 && normal(),
    },
    ...(intro && compactIntro
      ? [
          {
            component: insetDock ? inset(intro) : intro,
            basis: "auto" as const,
            shrink: 0,
            visible: (size: { height: number }) =>
              size.height >= 12 && compactIntro.visible(),
          },
        ]
      : []),
    {
      component: banner,
      basis: "auto",
      shrink: 0,
      visible: (size) =>
        visible() && Boolean(welcomeGeometry(size.width, size.height)),
    },
    {
      component: original,
      basis: 0,
      grow: 1,
      shrink: 1,
      minSize: 1,
      visible: () => !insetDock || !normal(),
    },
    ...(insetDock
      ? [
          {
            component: inset(viewport),
            basis: 0,
            grow: 1,
            shrink: 1,
            minSize: 1,
            visible: normal,
          },
          {
            component: insetDock,
            basis: "auto" as const,
            grow: 0,
            shrink: 1,
            minSize: 1,
            visible: normal,
          },
        ]
      : []),
  ]);
  registerLayoutLayer(root, original);
  host.setLayoutRoot(root);
  const installed = () => containsLayoutLayer(host.layoutRoot, root);
  return {
    installed,
    holdScrollPosition() {
      if (
        !installed() ||
        !("scrollTo" in viewport) ||
        typeof viewport.scrollTo !== "function" ||
        !("scrollTop" in viewport) ||
        typeof viewport.scrollTop !== "number"
      )
        return;
      const scroll = viewport as Pick<ScrollView, "scrollTop" | "scrollTo">;
      // Stop following the bottom before a click increases transcript height.
      scroll.scrollTo(scroll.scrollTop, { disableFollow: true });
    },
    dispose() {
      if (installed()) host.setLayoutRoot(original);
    },
  };
}
