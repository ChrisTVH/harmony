import { bindTranscript } from "./presentation-binding.ts";
import type {
  AssistantMessageComponent,
  ToolExecutionComponent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  MouseRegion,
  Spacer,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { withTranscriptRail } from "./transcript-rail.ts";

const answerStart = "\x1b]133;A\x07";
type NativeChat = Pick<Container, "children" | "handleMouse" | "render">;
const hasChildren = (node: Component | undefined): node is Container =>
  Boolean(node && "children" in node && Array.isArray(node.children));
// Pi's executable and an installed extension can resolve different copies
// of the same package, so identify native components by their host methods.
const isAssistant = (node: Component): node is AssistantMessageComponent =>
  "setHideThinkingBlock" in node &&
  typeof node.setHideThinkingBlock === "function" &&
  "updateContent" in node &&
  typeof node.updateContent === "function" &&
  hasChildren(node);
const isTool = (node: Component): node is ToolExecutionComponent =>
  "updateArgs" in node &&
  typeof node.updateArgs === "function" &&
  "updateResult" in node &&
  typeof node.updateResult === "function" &&
  "setExpanded" in node &&
  typeof node.setExpanded === "function";
const isUserMessage = (node: Component): boolean =>
  node.constructor.name === "UserMessageComponent" &&
  hasChildren(node) &&
  "setOutputPad" in node &&
  typeof node.setOutputPad === "function";
const isThinkingRegion = (node: Component): boolean =>
  typeof node.handleMouse === "function" &&
  "child" in node &&
  "onMouse" in node;
const isSpacer = (node: Component | undefined): boolean =>
  node?.constructor.name === "Spacer";

function thinkingChildren(
  assistant: AssistantMessageComponent,
): readonly Component[] {
  const body = assistant.children[0];
  return assistant.children.length === 1 && hasChildren(body)
    ? body.children
    : [];
}

function leadingThinking(
  assistant: AssistantMessageComponent,
): readonly Component[] {
  const children = thinkingChildren(assistant);
  let end = 0;
  let thoughts = 0;
  while (
    end < children.length &&
    (isSpacer(children[end]) || isThinkingRegion(children[end]!))
  ) {
    if (isThinkingRegion(children[end]!)) thoughts++;
    end++;
  }
  // Require an actual reply after the thoughts and leave the reply's spacer attached to it.
  if (!thoughts || end >= children.length) return [];
  while (isSpacer(children[end - 1])) end--;
  return children.slice(0, end);
}

function assistantPhase(
  component: AssistantMessageComponent,
): "reply" | "tools" | "boundary" {
  const { isStreaming, lastMessage: message } = component as unknown as {
    isStreaming?: boolean;
    lastMessage?: {
      stopReason?: string;
      content?: readonly { type: string; text?: string }[];
    };
  };
  if (isStreaming) return "boundary";
  if (message?.stopReason === "toolUse") return "tools";
  return message?.stopReason === "stop" &&
    Boolean(
      message.content?.some(
        (part) => part.type === "text" && part.text?.trim(),
      ),
    ) &&
    !message.content?.some((part) => part.type === "toolCall")
    ? "reply"
    : "boundary";
}

function finished(
  tool: ToolExecutionComponent,
): { isError: boolean } | undefined {
  const native = tool as unknown as {
    isPartial?: boolean;
    result?: { isError?: boolean };
  };
  return native.isPartial === false &&
    typeof native.result?.isError === "boolean"
    ? { isError: native.result.isError }
    : undefined;
}

function answerWithoutPrefix(
  assistant: AssistantMessageComponent,
  prefix: Container,
): Component {
  let offset = 0;
  return {
    render(width) {
      offset = prefix.render(width).length;
      const rows = assistant.render(width);
      if (!offset || offset >= rows.length) {
        offset = 0;
        return rows;
      }
      const tail = rows.slice(offset);
      if (rows[0]?.startsWith(answerStart)) tail[0] = answerStart + tail[0];
      return tail;
    },
    handleMouse(event) {
      return assistant.handleMouse({
        ...event,
        y: event.y + offset,
        height: event.height + offset,
      });
    },
    invalidate: () => assistant.invalidate(),
  };
}

/** Project completed native turns at render time. Pi still owns the original
 * chat children, updates, tool renderers and the independent reasoning toggles. */
export function bindTurnActivity(
  chat: NativeChat,
  theme: Pick<Theme, "fg">,
  active: () => boolean,
  beforeExpand?: () => void,
  toolsExpanded?: () => boolean,
): (() => void) | undefined {
  const projection = new Container();
  const decorated = new WeakMap<Component, Component>();
  const decoratePanel = (component: Component): Component => {
    const tool = isTool(component);
    if (!tool && !isUserMessage(component)) return component;
    const panel =
      decorated.get(component) ??
      withTranscriptRail(component, () => {
        const color = !tool
          ? "accent"
          : finished(component)?.isError
            ? "error"
            : "borderAccent";
        return theme.fg(color, "▌");
      });
    decorated.set(component, panel);
    return panel;
  };
  let globalExpanded = false;
  let stateByTool = new WeakMap<
    ToolExecutionComponent,
    { expanded: boolean }
  >();
  const originalRender = chat.render;
  const originalMouse = chat.handleMouse;
  let projected = false;

  const render = (width: number): readonly string[] => {
    // A real global toggle supersedes individual clicks, not a routine repaint.
    const expanded = toolsExpanded?.() ?? false;
    if (globalExpanded !== expanded) {
      globalExpanded = expanded;
      stateByTool = new WeakMap();
    }
    projected = active();
    if (!projected) return originalRender.call(chat, width);
    const components: Component[] = [];
    let collecting = false;
    let pending: Component[] = [];
    let tools: ToolExecutionComponent[] = [];
    const flush = () => {
      collecting = false;
      for (const component of pending) components.push(component);
      pending = [];
      tools = [];
    };
    for (const component of chat.children) {
      const phase = isAssistant(component)
        ? assistantPhase(component)
        : undefined;
      if (phase === "tools") {
        collecting = true;
        pending.push(component);
      } else if (collecting && isTool(component)) {
        tools.push(component);
        pending.push(component);
      } else if (phase === "reply" && isAssistant(component)) {
        const first = tools[0];
        const results = tools.map(finished);
        if (!first || results.some((result) => !result)) {
          flush();
          components.push(component);
          continue;
        }
        const prefix = new Container();
        prefix.children = [...leadingThinking(component)];
        const thoughts = pending.reduce(
          (count, node) =>
            count +
            (isAssistant(node)
              ? thinkingChildren(node).filter(isThinkingRegion).length
              : 0),
          prefix.children.filter(isThinkingRegion).length,
        );
        const errors = results.filter((result) => result?.isError).length;
        const counts = [
          theme.fg(
            "dim",
            tools.length + (tools.length === 1 ? " tool" : " tools"),
          ),
        ];
        if (thoughts)
          counts.push(
            theme.fg(
              "dim",
              thoughts +
                (thoughts === 1 ? " reasoning block" : " reasoning blocks"),
            ),
          );
        if (errors)
          counts.push(
            theme.fg("warning", errors + (errors === 1 ? " error" : " errors")),
          );
        const state = stateByTool.get(first) ?? { expanded: globalExpanded };
        stateByTool.set(first, state);
        const summary: Component = {
          render: (columns) => [
            truncateToWidth(
              "  " +
                theme.fg(
                  errors ? "warning" : "dim",
                  state.expanded ? "▾ " : "▸ ",
                ) +
                counts.join(theme.fg("dim", " · ")),
              columns,
            ),
          ],
          invalidate() {},
        };
        components.push(
          new Spacer(1),
          new MouseRegion(summary, (event) => {
            if (event.type !== "click" || event.button !== "left")
              return undefined;
            if (!state.expanded) beforeExpand?.();
            state.expanded = !state.expanded;
            return { handled: true };
          }),
        );
        if (state.expanded) {
          for (const node of pending) components.push(node);
          if (prefix.children.length) components.push(prefix);
        }
        components.push(
          prefix.children.length
            ? answerWithoutPrefix(component, prefix)
            : component,
        );
        pending = [];
        tools = [];
        collecting = false;
      } else if (collecting && isSpacer(component)) {
        pending.push(component);
      } else {
        // Failed, interrupted, unknown or live assistants end the group. Their
        // following tools stay visible even if a retry succeeds later.
        flush();
        components.push(component);
      }
    }
    flush(); // Never fold pending tools or an interrupted/incomplete turn.
    projection.children = components.map(decoratePanel);
    return projection.render(width);
  };
  const mouse = (event: TuiMouseEvent) =>
    projected ? projection.handleMouse(event) : originalMouse.call(chat, event);
  return bindTranscript(chat, render, mouse);
}
