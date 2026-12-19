import assert from "node:assert/strict";
import { test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { bindWelcomeResources } from "../../../src/tui/host/welcome-resources.ts";
import {
  type TUI,
  Container,
  MouseRegion,
  Spacer,
} from "@earendil-works/pi-tui";
import { withTranscriptRail } from "../../../src/tui/host/transcript-rail.ts";
import { bindTurnActivity } from "../../../src/tui/host/turn-activity.ts";

const plain = { fg: (_role: string, text: string) => text };
const line = (text: string) => ({ render: () => [text], invalidate() {} });
const reasoning = () =>
  new MouseRegion(line("reasoning detail"), () => ({ handled: true }));
function assistant(text: string, stopReason: string) {
  const body = new Container();
  body.children = [new Spacer(1), reasoning(), new Spacer(1), line(text)];
  const message = new Container();
  message.children = [body];
  return Object.assign(message, {
    lastMessage: { stopReason, content: [{ type: "text", text }] },
    setHideThinkingBlock() {},
    updateContent() {},
  });
}
const tool = (isPartial = false) =>
  Object.assign(line("tool details"), {
    isPartial,
    result: { isError: false },
    updateArgs() {},
    updateResult() {},
    setExpanded() {},
  });

test("completed activity folds independently without rewriting the native chat", () => {
  const chat = new Container();
  const native = [
    line("user prompt"),
    assistant("progress", "toolUse"),
    tool(),
    assistant("answer", "stop"),
    line("next prompt"),
    assistant("no-tool answer", "stop"),
    line("another prompt"),
    tool(true),
  ];
  chat.children = native;
  let anchors = 0;
  const dispose = bindTurnActivity(
    chat,
    plain,
    () => true,
    () => {
      anchors++;
    },
  );
  const collapsed = chat.render(115);
  assert.ok(
    collapsed.includes("answer") && collapsed.includes("no-tool answer"),
  );
  assert.equal(collapsed.filter((row) => row === "reasoning detail").length, 1);
  assert.equal(
    collapsed.filter((row) => row === "▌tool details").length,
    1,
    "pending tool remains visible",
  );
  const y = collapsed.findIndex((row) =>
    row.includes("▸ 1 tool · 2 reasoning blocks"),
  );
  assert.ok(y >= 0);
  assert.ok(
    chat.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y,
      screenX: 2,
      screenY: y,
      width: 115,
      height: collapsed.length,
      shift: false,
      alt: false,
      ctrl: false,
    })?.handled,
  );
  assert.equal(anchors, 1, "expanding pauses follow-end before layout grows");
  const expanded = chat.render(115);
  assert.equal(expanded.filter((row) => row === "reasoning detail").length, 3);
  assert.equal(expanded.filter((row) => row === "▌tool details").length, 2);
  assert.equal(chat.children, native);
  assert.ok(dispose);
  dispose();
  assert.ok(chat.render(115).every((row) => !row.includes("▾ 1 tool")));
});

test("transcript rail preserves panel content, shell markers, images and click columns", () => {
  let mouse: { x: number; width: number } | undefined;
  const start = "\x1b]133;A\x07";
  const image = "\x1b_Gf=100;test\x1b\\";
  const panel = withTranscriptRail(
    {
      render: (width) => [start + "a".repeat(width), "", image],
      handleMouse(event) {
        mouse = event;
        return { handled: true };
      },
      invalidate() {},
    },
    () => "▌",
  );
  assert.deepEqual(panel.render(15), [start + "▌" + "a".repeat(14), "", image]);
  assert.deepEqual(panel.render(8), [start + "a".repeat(8), "", image]);
  panel.handleMouse?.({
    type: "click",
    button: "left",
    x: 5,
    y: 0,
    screenX: 7,
    screenY: 0,
    width: 15,
    height: 3,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(mouse?.x, 4);
  assert.equal(mouse?.width, 14);
});

test("a tool rail switches from mint to the error color when its result fails", () => {
  const chat = new Container();
  const panel = tool(true);
  chat.children = [panel];
  const theme = { fg: (role: string, value: string) => role + ":" + value };
  const dispose = bindTurnActivity(chat, theme, () => true);
  assert.match(chat.render(115)[0]!, /^borderAccent:▌/u);
  panel.isPartial = false;
  panel.result.isError = true;
  assert.match(chat.render(115)[0]!, /^error:▌/u);
  assert.ok(dispose);
  dispose();
});

test("only a completed toolUse sequence may fold into its own successful reply", () => {
  for (const reason of ["error", "aborted", "length", "unsupported", ""]) {
    const chat = new Container();
    chat.children = [
      assistant("first attempt", "toolUse"),
      tool(),
      assistant("interrupted", reason),
      tool(),
      assistant("retry", "toolUse"),
      tool(),
      assistant("answer", "stop"),
    ];
    const dispose = bindTurnActivity(chat, plain, () => true);
    assert.ok(dispose);
    const rows = chat.render(115);
    assert.ok(
      rows.includes("first attempt") &&
        rows.includes("interrupted") &&
        rows.includes("answer"),
    );
    assert.ok(
      !rows.includes("retry") && rows.some((row) => row.includes("▸ 1 tool")),
    );
    assert.equal(rows.filter((row) => row === "▌tool details").length, 2);
    dispose();
  }
  const chat = new Container();
  chat.children = [
    assistant("progress", "toolUse"),
    tool(),
    Object.assign(assistant("live", "stop"), { isStreaming: true }),
  ];
  const dispose = bindTurnActivity(chat, plain, () => true);
  assert.ok(dispose);
  assert.ok(chat.render(115).includes("▌tool details"));
  dispose();
});

function fixture(chat: Container) {
  const header = line("header");
  const headers = new Container();
  headers.addChild(header);
  const resources = new Container();
  const document = new Container();
  document.children = [headers, resources, chat];
  const tui = {
    children: [document],
    mode: "fullscreen",
    terminal: { rows: 35 },
  } as unknown as TUI;
  let expanded = false;
  let welcome = false;
  return {
    resources,
    document,
    setWelcome: (value: boolean) => {
      welcome = value;
    },
    setExpanded: (value: boolean) => {
      expanded = value;
    },
    mount: (silent = false) =>
      bindWelcomeResources(
        tui,
        header,
        plain as unknown as Theme,
        () => welcome,
        () => expanded,
        () => !welcome && chat.children.length > 0,
        undefined,
        silent,
      ),
  };
}

test("active session leaves one row between startup resources and the first prompt", () => {
  const chat = new Container();
  const { document, resources, setWelcome, setExpanded, mount } = fixture(chat);
  resources.children = [line("[Extensions]"), line("  pi-harmony")];
  const release = mount();
  assert.ok(release);
  assert.equal(
    resources.render(115).at(-1),
    "  pi-harmony",
    "no extra row before the session starts",
  );
  setWelcome(true);
  for (const expanded of [false, true]) {
    setExpanded(expanded);
    assert.notEqual(
      resources.render(115).at(-1),
      "",
      "welcome layout stays unchanged",
    );
  }
  setWelcome(false);
  chat.children = [line("first prompt"), line("answer"), line("next prompt")];
  for (const expanded of [false, true]) {
    setExpanded(expanded);
    assert.deepEqual(document.render(115).slice(-6), [
      "[Extensions]",
      "  pi-harmony",
      "",
      "first prompt",
      "answer",
      "next prompt",
    ]);
  }
  resources.children = [];
  assert.deepEqual(resources.render(115), []);
  release();
});

test("silent startup keeps keyboard activity toggles independent of per-turn clicks", () => {
  const chat = new Container();
  chat.children = [
    assistant("progress", "toolUse"),
    tool(),
    assistant("done", "stop"),
    assistant("next progress", "toolUse"),
    tool(),
    assistant("next done", "stop"),
  ];
  const { resources, mount, setExpanded } = fixture(chat);
  const native = resources.render;
  const release = mount(true);
  assert.ok(release);
  assert.equal(resources.render, native);
  const count = () =>
    chat.render(115).filter((row) => row === "▌tool details").length;
  assert.equal(count(), 0);
  setExpanded(true);
  assert.equal(count(), 2);
  const rows = chat.render(115);
  const y = rows.findIndex((row) => row.includes("▾ 1 tool"));
  assert.ok(
    chat.handleMouse({
      type: "click",
      button: "left",
      x: 2,
      y,
      screenX: 2,
      screenY: y,
      width: 115,
      height: rows.length,
      shift: false,
      alt: false,
      ctrl: false,
    })?.handled,
  );
  assert.equal(count(), 1);
  assert.equal(count(), 1);
  setExpanded(false);
  assert.equal(count(), 0);
  setExpanded(true);
  assert.equal(count(), 2);
  release();
});

test("failed host mounts roll back both transcript layers and resource presentation", () => {
  for (const failure of ["read-only", "second-mouse", "none"]) {
    let calls = 0;
    const chat = new Proxy(new Container(), {
      defineProperty(target, key, descriptor) {
        if (
          failure === "second-mouse" &&
          key === "handleMouse" &&
          ++calls === 2
        )
          throw new TypeError("immutable");
        return Reflect.defineProperty(target, key, descriptor);
      },
    });
    if (failure === "read-only")
      Object.defineProperty(chat, "handleMouse", {
        value: chat.handleMouse,
        writable: false,
      });
    const { resources, mount } = fixture(chat);
    const native = [resources.render, chat.render, chat.handleMouse];
    const release = mount();
    assert.equal(Boolean(release), failure === "none");
    release?.();
    assert.deepEqual([resources.render, chat.render, chat.handleMouse], native);
    assert.ok(
      !Object.hasOwn(resources, "render") && !Object.hasOwn(chat, "render"),
    );
    assert.equal(Object.hasOwn(chat, "handleMouse"), failure === "read-only");
  }
});
