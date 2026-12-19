import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { selectChildOption } from "../../../src/tui/components/child-selector.ts";

function fixture(rows: number) {
  const terminal = { rows };
  let active: Component | undefined;
  const ui = {
    custom(
      factory: (
        tui: unknown,
        theme: unknown,
        keys: unknown,
        done: (value?: string) => void,
      ) => Component,
    ) {
      return new Promise<string | undefined>((resolve) => {
        active = factory(
          { terminal, requestRender() {} },
          { fg: (_color: string, text: string) => text },
          {
            matches: (input: string, key: string) =>
              input === (key === "tui.select.confirm" ? "\r" : "\x1b"),
          },
          resolve,
        );
      });
    },
  };
  const ctx = { mode: "tui", ui } as unknown as ExtensionCommandContext;
  return {
    ctx,
    terminal,
    render: (width: number) => active!.render(width),
    key: (input: string) => active!.handleInput?.(input),
  };
}

test("child selector keeps all choices and wrapped text reachable on a short terminal", async () => {
  const mock = fixture(9);
  const signal = new AbortController().signal;
  const chosen = selectChildOption(
    mock.ctx,
    "Child session\nfirst\nsecond\nthird\nfourth\nfifth",
    ["One", "Two", "Three", "Four", "Close"],
    signal,
  );
  const first = mock.render(21);
  assert.ok(first.length <= 7 && first.every((row) => visibleWidth(row) <= 21));
  assert.ok(first.includes("first"));
  assert.ok(!first.includes("fifth"));
  mock.key("\x1b[C");
  assert.ok(mock.render(21).includes("fifth"));
  for (let i = 0; i < 4; i++) mock.key("\x1b[B");
  assert.ok(mock.render(21).includes("› Close"));
  mock.terminal.rows = 5;
  assert.match(mock.render(21)[0]!, /^Enlarge terminal/);
  mock.key("\r");
  mock.terminal.rows = 9;
  assert.ok(mock.render(21).includes("› Close"));
  mock.key("\r");
  assert.equal(await chosen, "Close");
});

test("child selector cancels on abort and leaves RPC's native UI untouched", async () => {
  const mock = fixture(9);
  const abort = new AbortController();
  const pending = selectChildOption(
    mock.ctx,
    "Child session",
    ["Close"],
    abort.signal,
  );
  abort.abort();
  assert.equal(await pending, undefined);

  const rpc = {
    mode: "rpc",
    ui: { select: async (_title: string, options: string[]) => options[0] },
  } as unknown as ExtensionCommandContext;
  assert.equal(
    await selectChildOption(
      rpc,
      "Child session",
      ["Close"],
      new AbortController().signal,
    ),
    "Close",
  );
});
