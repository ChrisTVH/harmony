import { bindTranscript } from "./presentation-binding.ts";
import {
  Container,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  formatWelcomeNotice,
  type WelcomeFrame,
} from "../components/welcome-resources.ts";
import { insetWelcomeRows } from "../components/welcome.ts";

export type WelcomeNoticeLayout = WelcomeFrame & { expanded: boolean };
type Transcript = Pick<Container, "children" | "render" | "handleMouse">;
const passive = new Set(["Text", "ThemedText", "Markdown", "DynamicBorder"]);
const passiveKind = (component: Component): string | undefined => {
  if (component.handleMouse || component.handleInput) return;
  const kind = component.constructor.name;
  return passive.has(kind) ? kind : undefined;
};

function isNativeShell(component: Component): boolean {
  return (
    component.constructor.name === "BashExecutionComponent" &&
    "appendOutput" in component &&
    typeof component.appendOutput === "function" &&
    "getCommand" in component &&
    typeof component.getCommand === "function" &&
    "setComplete" in component &&
    typeof component.setComplete === "function" &&
    "setExpanded" in component &&
    typeof component.setExpanded === "function"
  );
}

/** Pi emits /hotkeys, /changelog and update cards as sibling text, Markdown
 * and border components. Detect the complete passive frame rather than the
 * translated wording, so its short heading stays with the left-aligned body. */
function framedNotices(children: readonly Component[]): Set<Component> {
  const framed = new Set<Component>();
  let first = -1;
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    const kind = passiveKind(node);
    if (kind === "DynamicBorder") {
      if (first >= 0) {
        for (let row = first; row <= i; row++) framed.add(children[row]!);
        first = -1;
      } else first = i;
    } else if (!kind && node.constructor.name !== "Spacer") first = -1;
  }
  return framed;
}

/** Pi renders status, warning and error notifications as passive text in the
 * transcript. Use those same components and styles, not message allowlists. */
export function bindWelcomeNotices(
  chat: Transcript,
  geometry: (columns: number) => WelcomeNoticeLayout | undefined,
): (() => void) | undefined {
  const projection = new Container();
  const originalRender = chat.render;
  const originalMouse = chat.handleMouse;
  let projected = false;
  const render = (columns: number): readonly string[] => {
    const layout = geometry(columns);
    projected = Boolean(layout);
    if (!layout) return originalRender.call(chat, columns);
    const framed = framedNotices(chat.children);
    projection.children = chat.children.map((component) => {
      if (isNativeShell(component))
        return {
          // Native wrapping, borders, running state and Ctrl+O must all
          // measure against the same width as the welcome editor.
          render: () =>
            insetWelcomeRows(component.render(layout.width), layout.left),
          handleMouse(event) {
            const x = event.x - layout.left;
            if (x < 0 || x >= layout.width) return;
            return component.handleMouse?.({
              ...event,
              x,
              width: layout.width,
            });
          },
          invalidate: () => component.invalidate(),
        };
      // Leave interactive/custom UI, messages, images and tool renderers intact.
      const kind = passiveKind(component);
      if (!kind) return component;
      const candidate = (component as Component & { paddingX?: unknown })
        .paddingX;
      const padding =
        (kind === "Text" || kind === "ThemedText") &&
        typeof candidate === "number" &&
        Number.isInteger(candidate) &&
        candidate >= 0
          ? Math.min(candidate, 8)
          : 0;
      return {
        render: () =>
          formatWelcomeNotice(
            component.render(layout.width + padding * 2),
            layout,
            columns,
            padding,
            layout.expanded ||
              framed.has(component) ||
              kind === "Markdown" ||
              kind === "DynamicBorder",
          ),
        invalidate: () => component.invalidate(),
      };
    });
    return projection.render(columns);
  };
  const mouse = (event: TuiMouseEvent) =>
    projected ? projection.handleMouse(event) : originalMouse.call(chat, event);
  return bindTranscript(chat, render, mouse);
}
