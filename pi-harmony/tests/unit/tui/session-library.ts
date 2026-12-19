import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import {
  sessionLastOpened,
  sessionMenuRows,
  showSessionLibrary,
  type SessionMenu,
} from "../../../src/tui/screens/session-library.ts";

const BEL = "\x07";

const ESC = "\x1b";

const menu: SessionMenu<string> = {
  title: "Sessions",
  rows: [
    {
      label: "Current project",
      branch: {
        title: "Current project",
        rows: [
          { label: "Café 🎉", search: "first-id", value: "first-id" },
          {
            label: "Café 🎉",
            search: "second-id",
            value: "second-id",
            detail: sessionLastOpened(0),
          },
        ],
      },
    },
    { label: "Other projects\x1b[2J\r\n", value: "other" },
  ],
};

function start(signal?: AbortSignal, root = menu) {
  let shown: (Component & { dispose?(): void }) | undefined;
  const ui = {
    custom: (factory, options) =>
      new Promise((resolve) => {
        assert.equal(options?.overlay, false);
        shown = factory(
          { requestRender: () => {} } as never,
          {
            fg: (_color: string, text: string) => text,
          } as never,
          getKeybindings() as never,
          resolve,
        ) as typeof shown;
      }),
  } as Pick<ExtensionUIContext, "custom">;
  const result = showSessionLibrary(ui, root, signal);
  assert.ok(shown);
  return { result, shown };
}

test("inline library navigates branches, searches by title or ID, and returns the stable value", async () => {
  const { result, shown } = start();
  shown.handleInput?.("\r");
  shown.handleInput?.("\x1b");
  assert.equal(shown.render(70)[2], "Sessions");
  shown.handleInput?.("\r");
  assert.match(shown.render(70).join("\n"), /Sessions › Current project/);
  for (const char of "cafe second") shown.handleInput?.(char);
  assert.match(
    shown.render(80).join("\n"),
    /Café.+Last opened: 1970-01-01 00:00 UTC/,
  );
  shown.handleInput?.("\r");
  assert.equal(await result, "second-id");
});

test("cancelled and disposed library never selects an action", async () => {
  const controller = new AbortController();
  const first = start(controller.signal);
  controller.abort();
  first.shown.handleInput?.("\r");
  assert.equal(await first.result, undefined);
  const disposed = start();
  disposed.shown.dispose?.();
  assert.equal(await disposed.result, undefined);
  const cancelled = start();
  cancelled.shown.handleInput?.("\x1b");
  assert.equal(await cancelled.result, undefined);
});

test("output fits without unsafe controls and last-opened never guesses", async () => {
  const { result, shown } = start();
  for (const width of [1, 12, 20, 40, 80]) {
    const lines = shown.render(width);
    assert.equal(lines[0], "─".repeat(width));
    assert.equal(lines.at(-1), "─".repeat(width));
    assert.equal(lines.filter((line) => line === "─".repeat(width)).length, 2);
    if (width >= 20) {
      assert.match(
        (lines[1] ?? "").replace(
          new RegExp(String.raw`${ESC}_pi:\/?fc${BEL}`, "gu"),
          "",
        ),
        /^> Type to search/u,
      );
      assert.equal(lines[2], "Sessions");
      assert.match(lines.at(-2) ?? "", /Navigate/u);
    }
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width);
      assert.doesNotMatch(line, new RegExp(String.raw`${ESC}\[2J|\r|\n`, "u"));
    }
  }
  assert.equal(sessionLastOpened(undefined), "Last opened: unknown");
  assert.equal(sessionLastOpened(Number.MAX_VALUE), "Last opened: unknown");
  assert.equal(sessionMenuRows(menu, "current project").length, 1);
  shown.dispose?.();
  assert.equal(await result, undefined);
});

test("leaving a loading branch discards its late result and keeps the parent open", async () => {
  const { promise, resolve } = Promise.withResolvers<SessionMenu<string>>();
  let loadSignal: AbortSignal | undefined;
  const { shown, result } = start(undefined, {
    title: "Sessions",
    rows: [
      {
        label: "Children",
        load(signal) {
          loadSignal = signal;
          return promise;
        },
      },
    ],
  });
  shown.handleInput?.("\r");
  await Promise.resolve();
  assert.match(shown.render(70).join("\n"), /Loading…/u);
  shown.handleInput?.("\x1b");
  assert.equal(loadSignal?.aborted, true);
  resolve({ title: "Late branch", rows: [] });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shown.render(70)[2], "Sessions");
  shown.handleInput?.("\x1b");
  assert.equal(await result, undefined);
});

test("long descriptions use the rest of the terminal and the selected one wraps when narrow", async () => {
  const first =
    "Inspect the supported Memory entries locally, without sending them to a model.";
  const second =
    "Search saved preferences locally, without sending the query or results to the model.";
  const { shown, result } = start(undefined, {
    title: "Memory",
    rows: [
      { label: "Show", detail: first, value: "show" },
      { label: "Search", detail: second, value: "search" },
    ],
  });
  const wide = shown.render(100).join("\n");
  assert.ok(wide.includes("› Show    " + first));
  assert.ok(wide.includes("  Search  " + second));
  assert.ok(!wide.includes("…"));
  for (const width of [24, 44]) {
    const lines = shown.render(width);
    assert.match(lines.join(" ").replace(/\s+/gu, " "), /to a model\./u);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  }
  shown.handleInput?.("\x1b[B");
  assert.match(
    shown.render(50).join(" ").replace(/\s+/gu, " "),
    /results to the model\./u,
  );
  shown.handleInput?.("\r");
  assert.equal(await result, "search");
});
