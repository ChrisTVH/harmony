import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Container,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  formatWelcomeNotice,
  renderNamedStartupResources,
} from "../components/welcome-resources.ts";
import { insetWelcomeRows, welcomeGeometry } from "../components/welcome.ts";

import { replaceMethod } from "./presentation-binding.ts";
import { bindTurnActivity } from "./turn-activity.ts";
import { bindWelcomeNotices } from "./welcome-notices.ts";

type Parent = Component & { children: Component[] };
const isParent = (component: Component | undefined): component is Parent =>
  Boolean(
    component && "children" in component && Array.isArray(component.children),
  );

/** Pi has no resource-list render hook. Decorate its sibling container only
 * when the startup header identifies a unique, known document layout. Do
 * not remove children: Pi still owns warnings and expansion. */
export function bindWelcomeResources(
  tui: TUI,
  header: Component,
  theme: Theme,
  visible: () => boolean,
  expanded: () => boolean,
  groupTurns: () => boolean,
  beforeExpand?: () => void,
  silent = false,
): (() => void) | undefined {
  const candidates = tui.children.flatMap((document) => {
    if (!isParent(document) || document.children.length !== 3) return [];
    const [headerRegion, resourceRegion, transcript] = document.children;
    if (
      !isParent(headerRegion) ||
      !headerRegion.children.includes(header) ||
      !isParent(resourceRegion) ||
      !isParent(transcript)
    )
      return [];
    return [{ resources: resourceRegion, transcript }];
  });
  if (candidates.length !== 1 || !candidates[0]) return;
  const { resources, transcript } = candidates[0];
  if (typeof transcript.handleMouse !== "function") return;
  const chat = transcript as Pick<
    Container,
    "children" | "render" | "handleMouse"
  >;
  const mountTurns = () =>
    bindTurnActivity(
      chat,
      theme,
      () => tui.mode === "fullscreen" && groupTurns(),
      beforeExpand,
      expanded,
    );
  if (silent) return mountTurns();

  const render = resources.render.bind(resources);
  const releaseResources = replaceMethod(resources, "render", (columns) => {
    // Ask the native list for unwrapped logical rows so a long path
    // never splits before its display name has been extracted.
    const lines = render(Math.max(columns, 8192));
    const layout = visible()
      ? welcomeGeometry(columns, tui.terminal.rows)
      : undefined;
    const isExpanded = expanded();
    if (!layout || isExpanded) {
      const width = layout?.width ?? columns;
      const rows = renderNamedStartupResources(
        lines,
        width,
        theme,
        isExpanded,
      ).flatMap((row) => wrapTextWithAnsi(row.trimEnd(), width));
      if (layout) return insetWelcomeRows(rows, layout.left);
      // The resource region ends immediately before the transcript. Put the
      // gap here so the welcome and spacing between messages stay unchanged.
      if (
        groupTurns() &&
        rows.length &&
        stripVTControlCharacters(rows.at(-1)!).trim()
      )
        rows.push("");
      return rows;
    }
    const rows = renderNamedStartupResources(
      lines,
      layout.width,
      theme,
      false,
      columns,
    );
    if (rows !== lines) return rows;
    // Startup may have diagnostics but no loaded resource sections at all.
    return formatWelcomeNotice(render(layout.width), layout, columns, 0, false);
  });
  if (!releaseResources) return;
  const releaseNotices = bindWelcomeNotices(chat, (columns) => {
    const layout = visible()
      ? welcomeGeometry(columns, tui.terminal.rows)
      : undefined;
    return layout ? { ...layout, expanded: expanded() } : undefined;
  });
  if (!releaseNotices) {
    releaseResources();
    return;
  }
  const releaseTurns = mountTurns();
  if (!releaseTurns) {
    releaseNotices();
    releaseResources();
    return;
  }
  return () => {
    releaseTurns();
    releaseNotices();
    releaseResources();
  };
}
