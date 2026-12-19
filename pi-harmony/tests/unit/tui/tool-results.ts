import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  AgentToolResult,
  ExtensionAPI,
  Theme,
  ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { Box, Text, visibleWidth } from "@earendil-works/pi-tui";
import {
  harmonyResultRenderer,
  mcpResultRenderer,
} from "../../../src/tui/renderers/tool-results.ts";

import { registerHarmonyResultRenderers } from "../../../extensions/host/tool-results.ts";

const ESC = "\x1b";

const theme = { fg: (_tone: string, text: string) => text } as Theme;
function rows(
  tool: string,
  text: string,
  expanded = false,
  details: unknown = {},
  isError = false,
  width = 100,
): string[] {
  const context = {
    isError,
    keyHint: (_key: string, label: string) => "Ctrl+O " + label,
  } as Parameters<NonNullable<ReturnType<typeof harmonyResultRenderer>>>[3];
  const result: AgentToolResult<unknown> = {
    content: [{ type: "text", text }],
    details,
  };
  const render = harmonyResultRenderer(tool);
  assert.ok(render);
  const displayed = render(
    result,
    { expanded, isPartial: false },
    theme,
    context,
  ).render(width);
  assert.equal(
    result.content[0]?.type === "text" && result.content[0].text,
    text,
  );
  assert.equal(result.details, details);
  assert.ok(displayed.every((line) => visibleWidth(line) <= width));
  return displayed.map((line) => line.trimEnd());
}

test("directory result previews names, types and pagination, without changing the payload", () => {
  const dirs = [
    "dir",
    ...Array.from({ length: 12 }, (_, index) => "file-" + index),
  ];
  const packet = JSON.stringify({
    path: "docs",
    entries: [
      { kind: "directory", name: dirs[0] },
      ...dirs.slice(1).map((name) => ({ kind: "file", name })),
      { kind: "symlink", name: "alias" },
    ],
    next_after: "alias",
    skipped_non_utf8: 1,
  });
  const preview = rows("harmony_ls", packet);
  assert.deepEqual(preview.slice(0, 3), [
    "docs · 14 entries",
    "dir/",
    "file-0",
  ]);
  assert.ok(preview.includes('Next page after: "alias"'));
  assert.ok(preview.includes("1 non-UTF-8 name skipped"));
  assert.ok(preview.at(-1)?.includes("Ctrl+O to expand"));
  assert.ok(!preview.includes("file-11"));
  const expanded = rows("harmony_ls", packet, true);
  assert.ok(expanded.includes("file-11"));
  assert.ok(expanded.includes("alias  (symlink)"));
  assert.ok(!expanded.join("\n").includes("Ctrl+O"));
});

test("grep previews the location, preserves expanded context and escapes terminal controls", () => {
  const packet = JSON.stringify({
    matches: [
      {
        path: "docs/file",
        line: 12,
        match: { text: "\u001b]52;data\u0007", line_truncated: true },
        before: [{ text: "earlier", line_truncated: false }],
        after: [{ text: "later", line_truncated: false }],
      },
    ],
    skipped_files: 2,
    truncated: true,
  });
  const result = rows("harmony_grep", packet, true);
  assert.ok(result.includes("1 match"));
  assert.ok(
    result.some(
      (row) =>
        row.includes("docs/file:12") &&
        row.includes("\\u{1b}") &&
        row.includes("[excerpt]"),
    ),
  );
  assert.ok(result.includes("  Before │ earlier"));
  assert.ok(result.includes("  After  │ later"));
  assert.ok(result.includes("2 files skipped"));
  assert.ok(!rows("harmony_grep", packet).includes("  Before │ earlier"));
  assert.ok(result.every((line) => !line.includes("\u001b")));
});

test("protected details never become visible, and ordinary text, errors and wrapping survive", () => {
  const receipt = "[Harmony: file output not retained.]";
  assert.deepEqual(
    rows("harmony_read", receipt, false, { text: "Never render this" }),
    [receipt],
  );
  assert.deepEqual(rows("harmony_read", "1: example"), ["1: example"]);
  assert.deepEqual(rows("harmony_ls", "Permission denied", false, {}, true), [
    "Permission denied",
  ]);
  assert.deepEqual(
    rows("harmony_status", '{"ready":true,"protocol_version":1}'),
    ["Harmony backend ready", "Protocol version: 1"],
  );
  assert.ok(
    rows(
      "harmony_find",
      '{"paths":["docs/very-long-filename.md"],"truncated":false}',
      true,
      {},
      false,
      9,
    ).length > 2,
  );
  const long = "1: " + "x".repeat(2000);
  const compact = rows("harmony_read", long, false, {}, false, 115);
  assert.equal(compact.length, 2);
  assert.ok(compact[1]?.includes("Ctrl+O"));
  assert.ok(rows("harmony_read", long, true, {}, false, 115).length > 10);
  assert.equal(harmonyResultRenderer("harmony_view"), undefined);
  assert.equal(harmonyResultRenderer("harmony_secret"), undefined);
  assert.equal(harmonyResultRenderer("read"), undefined);
});

const renderContext = {
  isError: false,
  keyHint: (_key: string, label: string) => "Ctrl+O " + label,
} as Parameters<NonNullable<ReturnType<typeof mcpResultRenderer>>>[3];

test("MCP renderer shows JSON fields first and preserves the full published result", () => {
  let resolve: ToolRendererResolver | undefined;
  registerHarmonyResultRenderers({
    registerToolRenderer: (resolver) => {
      resolve = resolver;
    },
  } as ExtensionAPI);
  assert.ok(resolve);
  const renderCall = () => new Text("fixture/inspect");
  const renderResult = () => new Text("Native result");
  const native = { renderCall, renderResult };
  const resolved = resolve("mcp__fixture__inspect", () => native);
  assert.equal(resolved?.renderCall, renderCall);
  assert.notEqual(resolved?.renderResult, renderResult);
  assert.equal(
    resolve("other_tool", () => native),
    native,
  );
  assert.equal(
    resolve("mcp__missing__renderer", () => undefined),
    undefined,
  );
  const render = resolved?.renderResult;
  assert.ok(render);
  const result: AgentToolResult<unknown> = {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          id: "request",
          ok: true,
          result: {
            description: "Create vector text",
            exact_key: "line\nnext",
            inputSchema: {
              $ref: "#/definitions/type",
              unsafe: "\u001b]52;opaque\u0007",
            },
          },
          revision: 1,
        }),
      },
    ],
    details: { hidden: "Not part of the published result" },
  };
  const original = JSON.stringify(result);
  const preview = render(
    result,
    { expanded: false, isPartial: false },
    theme,
    renderContext,
  )
    .render(65)
    .map((x) => x.trimEnd());
  assert.deepEqual(preview.slice(1, 5), [
    "MCP result",
    "result:",
    "  description: Create vector text",
    "  exact_key: line",
  ]);
  assert.ok(preview.at(-1)?.includes("Ctrl+O"));
  assert.ok(preview.every((row) => visibleWidth(row) <= 65));
  const expanded = render(
    result,
    { expanded: true, isPartial: false },
    theme,
    renderContext,
  )
    .render(100)
    .join("\n");
  assert.match(expanded, /\$ref: #\/definitions\/type/u);
  assert.match(expanded, /id: request/u);
  assert.match(expanded, /revision: 1/u);
  assert.ok(expanded.includes("\\u{1b}"));
  assert.doesNotMatch(expanded, new RegExp(String.raw`Not part|${ESC}`, "u"));
  assert.equal(JSON.stringify(result), original);
});

test("MCP native renderer keeps errors, images, progress and links to truncated results", () => {
  const original = new Text("Native result");
  let last: unknown = "not called";
  const render = mcpResultRenderer(
    "mcp__fixture__echo",
    (_result, _options, _theme, context) => {
      last = context.lastComponent;
      return original;
    },
  );
  assert.ok(render);
  const complete = { expanded: false, isPartial: false };
  const context = { ...renderContext, lastComponent: new Text("Formatted") };
  const json = { type: "text", text: '{"a": 1}' } as const;
  for (const [result, options, ctx] of [
    [{ content: [json], details: {} }, complete, { ...context, isError: true }],
    [
      { content: [json], details: {} },
      { ...complete, isPartial: true },
      context,
    ],
    [
      { content: [json], details: { fullOutputPath: "/tmp/output" } },
      complete,
      context,
    ],
    [
      {
        content: [{ type: "image", mimeType: "image/png", data: "fixture" }],
        details: {},
      },
      complete,
      context,
    ],
    [
      { content: [{ type: "text", text: '{"incomplete": ...' }], details: {} },
      complete,
      context,
    ],
    [
      { content: [{ type: "text", text: "ordinary text" }], details: {} },
      complete,
      context,
    ],
    [
      {
        content: [{ type: "text", text: '{"large": 9223372036854775807}' }],
        details: {},
      },
      complete,
      context,
    ],
  ] as const) {
    assert.equal(
      render({ ...result, content: [...result.content] }, options, theme, ctx),
      original,
    );
    assert.equal(last, undefined);
  }
});

test("MCP ellipsis and its narrow hint keep the enclosing tool background", () => {
  const fgTheme = {
    fg: (tone: string, text: string) =>
      (tone === "muted" ? "\x1b[2;37m" : "\x1b[36m") + text + "\x1b[22;39m",
  } as Theme;
  const render = mcpResultRenderer(
    "mcp__fixture__echo",
    () => new Text("Native"),
  );
  assert.ok(render);
  const result = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ field: "画".repeat(80) }),
      },
    ],
    details: {},
  };
  const box = new Box(
    0,
    0,
    (line) => "\x1b[48;2;32;46;42m" + line + "\x1b[49m",
  );
  box.addChild(
    render(
      result,
      { expanded: false, isPartial: false },
      fgTheme,
      renderContext,
    ),
  );
  for (const width of [1, 25, 115]) {
    const lines = box.render(width);
    assert.ok(lines.some((line) => line.includes("…")));
    for (const line of lines) {
      assert.equal(visibleWidth(line), width);
      assert.ok(line.startsWith("\x1b[48;2;32;46;42m"));
      assert.ok(line.endsWith("\x1b[49m"));
      assert.ok(!line.slice(0, -5).includes("\x1b[49m"));
      assert.ok(!line.includes("\x1b[0m"));
    }
  }
});

test("MCP hidden line count follows expanded word wrapping at each width", () => {
  const render = mcpResultRenderer(
    "mcp__fixture__echo",
    () => new Text("Native"),
  );
  assert.ok(render);
  const value = {
    description: "A long line of words and wide glyphs 東京 ".repeat(12),
    items: Array.from({ length: 8 }, (_, i) => `Item ${i}`),
  };
  const result = {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    details: {},
  };
  const compact = render(
    result,
    { expanded: false, isPartial: false },
    theme,
    renderContext,
  );
  const expanded = render(
    result,
    { expanded: true, isPartial: false },
    theme,
    renderContext,
  );
  const counts = [52, 105].map((width) => {
    const preview = compact.render(width);
    const hint = preview.at(-1);
    assert.ok(hint && hint.includes("Ctrl+O to expand"));
    const hidden = expanded.render(width).length - (preview.length - 1);
    assert.ok(hint.includes(`${hidden} more lines`), hint);
    return hidden;
  });
  assert.ok(counts[0]! > counts[1]!);
});

test("Harmony colored tool cards share background-safe clipping and accurate visual line counts", () => {
  const theme = {
    fg: (_tone: string, text: string) => "\x1b[36m" + text + "\x1b[39m",
  } as Theme;
  const long = "Repeated fragment with accents and wide characters 漢 ".repeat(
    14,
  );
  const cases = [
    ["harmony_read", "1: " + long, false],
    [
      "harmony_ls",
      JSON.stringify({
        path: "docs",
        entries: [{ name: long, kind: "file" }],
        next_after: null,
        skipped_non_utf8: 0,
      }),
      false,
    ],
    [
      "harmony_find",
      JSON.stringify({ paths: [long], truncated: false }),
      false,
    ],
    [
      "harmony_grep",
      JSON.stringify({
        matches: [
          {
            path: "docs/file",
            line: 1,
            match: { text: long, line_truncated: false },
            before: [],
            after: [],
          },
        ],
        skipped_files: 0,
        truncated: false,
      }),
      false,
    ],
    ["harmony_websearch", JSON.stringify({ title: long }), false],
    ["harmony_exec_command", JSON.stringify({ stdout: long }), false],
    ["harmony_knowledge_search", JSON.stringify({ excerpt: long }), false],
    ["harmony_execute", JSON.stringify({ output: long }), false],
    ["harmony_delegate", JSON.stringify({ report: long }), false],
    ["harmony_status", "Error: " + long, true],
  ] as const;
  for (const [tool, text, isError] of cases) {
    const render = harmonyResultRenderer(tool);
    assert.ok(render, tool);
    const result = { content: [{ type: "text" as const, text }], details: {} };
    const context = { ...renderContext, isError };
    const background = isError ? "\x1b[48;2;54;35;36m" : "\x1b[48;2;32;46;42m";
    const compact = render(
      result,
      { expanded: false, isPartial: false },
      theme,
      context,
    );
    const expanded = render(
      result,
      { expanded: true, isPartial: false },
      theme,
      context,
    );
    const box = new Box(0, 0, (line) => background + line + "\x1b[49m");
    box.addChild(compact);
    for (const width of [50, 110]) {
      const lines = box.render(width);
      const hint = lines.at(-1);
      const hidden = expanded.render(width).length - lines.length + 1;
      assert.ok(hint?.includes(hidden + " more lines"), tool);
      assert.ok(
        lines.slice(0, -1).some((line) => line.includes("…")),
        tool,
      );
      assert.ok(
        lines.every(
          (line) => line.startsWith(background) && !line.includes("\x1b[0m"),
        ),
        tool,
      );
    }
  }
});

test("MCP preview formats JSON beside an image without changing the native image path", () => {
  const image = {
    type: "image",
    mimeType: "image/png",
    data: "fixture",
  } as const;
  const text = {
    type: "text",
    text: '{"id":"reply","ok":true,"result":{"width":1080,"height":1080}}',
  } as const;
  const result = { content: [image, text], details: {} };
  const original = JSON.stringify(result);
  const render = mcpResultRenderer(
    "mcp__fixture__preview",
    (displayResult, _options, _theme, context) => {
      assert.deepEqual(displayResult.content, [image]);
      assert.equal(displayResult.content[0], image);
      assert.equal(context.lastComponent, undefined);
      return new Text(
        context.showImages ? "" : "[Image: [image/png] 1080x1080]",
        0,
        0,
      );
    },
  );
  assert.ok(render);
  for (const showImages of [false, true]) {
    for (const expanded of [false, true]) {
      const visible: string[] = render(
        result,
        { expanded, isPartial: false },
        theme,
        { ...renderContext, showImages },
      )
        .render(51)
        .map((line) => line.trimEnd());
      assert.ok(
        visible.includes("MCP result") &&
          visible.includes("  width: 1080") &&
          visible.includes("  height: 1080"),
      );
      assert.equal(
        visible.includes("[Image: [image/png] 1080x1080]"),
        !showImages,
      );
      assert.ok(!visible.join("\n").includes(text.text));
      assert.equal(JSON.stringify(result), original);
    }
  }
});
