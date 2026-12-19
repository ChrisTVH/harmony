import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  CURSOR_MARKER,
  renderFakeCursor,
  stripTerminalSequences,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { attachmentChip } from "../../../src/tui/editor/attachments.ts";
import { promptHighlighter } from "../../../src/tui/editor/prompt-markdown.ts";
import { formatUserPrompt } from "../../../src/tui/renderers/user-prompt.ts";

test("prompt transcript renders compact chips without rewriting Markdown or literal examples", () => {
  const reference = 'Reference: "/project/guía.md" (lines 2–4)';
  const attachment = '[Harmony attachment: "a`b.png"]';
  const footer =
    "\n\nTemporary copies for this session (use harmony_view for images or harmony_read for text):\n" +
    '- "/tmp/harmony/operator-attachments/batch/a-b.png"';
  assert.equal(
    formatUserPrompt(
      "# Heading\n**Bold** " + reference + " " + attachment + footer,
    ),
    "# Heading\n**Bold** ` ⟦@ guía.md #L2–4⟧ ` `` ⟦$ a`b.png⟧ ``",
  );
  for (const literal of [
    "`" + reference + "`",
    "    " + reference,
    "```md\n" + attachment + "\n```",
    '\\[Harmony attachment: "a.png"]',
    'Reference: "\\u001bfile"',
  ]) {
    assert.equal(formatUserPrompt(literal), literal);
  }
  assert.match(
    formatUserPrompt(reference + footer),
    /Temporary copies/u,
    "a reference does not hide arbitrary prose",
  );
});

test("draft Markdown respects logical wrapping, leaves cursor controls in place and only colors live chips", () => {
  const chip = attachmentChip(
    { path: "📷.png", kind: "file", media: "image", mode: "attach" },
    "a123",
  );
  const lines = [
    "# Heading",
    "Lead **bold word** " + chip,
    "```ts",
    "**literal**",
    "```",
  ];
  const fg = (color: string, value: string) =>
    "<" + color + ">" + value + "</" + color + ">";
  const paint = promptHighlighter(
    { fg, bold: (value) => "<bold>" + value + "</bold>" },
    (token) => (token === chip ? "attach" : undefined),
  );
  const full = (i: number) =>
    paint(lines[i]!, { logicalLine: i, startCol: 0, text: lines[i]! }, lines);
  assert.equal(full(0), "<mdHeading><bold># Heading</bold></mdHeading>");
  assert.equal(full(3), "<mdCodeBlock>**literal**</mdCodeBlock>");
  assert.equal(full(2), "<mdCodeBlockBorder>```ts</mdCodeBlockBorder>");
  const text = "word** " + chip;
  const row =
    "  wo\x1b]1337;CursorShape=1\x07\x1b[7mr\x1b[27md** " + chip + "  ";
  const painted = paint(
    row,
    { logicalLine: 1, startCol: lines[1]!.indexOf(text), text },
    lines,
  );
  assert.ok(
    painted.includes("\x1b]1337;CursorShape=1\x07\x1b[7m") &&
      painted.includes("\x1b[27m"),
  );
  assert.ok(painted.includes("<borderAccent>⟦📷.png⟧</borderAccent>"));
  assert.equal(
    visibleWidth(row),
    visibleWidth(painted.replace(/<[^>]*>/gu, "")),
  );
  assert.equal(
    stripTerminalSequences(painted).replace(/<[^>]*>/gu, ""),
    "  word** ⟦📷.png⟧  ",
  );
  const copy = "⟦📷.png⟧";
  assert.equal(
    paint(copy, { logicalLine: 0, startCol: 0, text: copy }, [copy]),
    copy,
  );
});

test("native Pi cursor survives movement over an attachment badge and styled prose", () => {
  const chip = attachmentChip(
    { path: "shot_1.png", kind: "file", media: "image", mode: "attach" },
    "07",
  );
  const source = "**open** " + chip;
  const paint = promptHighlighter(
    {
      fg: (color, value) => "\x1b[36m" + value + "\x1b[39m",
      bold: (value) => value,
    },
    (token) => (token === chip ? "attach" : undefined),
  );
  for (const char of ["o", "_", "⟧"]) {
    const index = char === "o" ? source.indexOf("open") : source.indexOf(char);
    const cursor = CURSOR_MARKER + renderFakeCursor(char);
    const row = source.slice(0, index) + cursor + source.slice(index + 1);
    const painted = paint(row, { logicalLine: 0, startCol: 0, text: source }, [
      source,
    ]);
    assert.ok(
      painted.includes(cursor),
      "leave the complete cursor sequence and payload intact",
    );
    assert.equal(stripTerminalSequences(painted), "**open** ⟦shot_1.png⟧");
    assert.equal(visibleWidth(painted), visibleWidth(source));
  }
});

test("Markdown leaves shell commands and raw attachment and reference paths unstyled", () => {
  const paint = promptHighlighter(
    {
      fg: (color, value) => "<" + color + ">" + value + "</" + color + ">",
      bold: (value) => value,
    },
    () => undefined,
  );
  for (const text of [
    '! printf "**hello**"',
    '!! printf "__hello__"',
    "/goal **not Markdown**",
  ]) {
    assert.equal(
      paint(text, { logicalLine: 0, startCol: 0, text }, [text]),
      text,
    );
  }
  const line =
    '**open** $"path with __underscores__.png" @__file__.md ⟦__unbound__.png⟧ and `code`';
  assert.equal(
    paint(line, { logicalLine: 0, startCol: 0, text: line }, [line]),
    '<accent>**open**</accent> $"path with __underscores__.png" @__file__.md ⟦__unbound__.png⟧ and <mdCode>`code`</mdCode>',
  );
});

test("the paste label is colored only while Pi owns its live paste ID", () => {
  const line = "[paste #7 +11 lines] [paste #8 1200 chars]";
  const visual = { logicalLine: 0, startCol: 0, text: line };
  const lines = [line];
  const paint = promptHighlighter(
    {
      fg: (color, value) => "<" + color + ">" + value + "</" + color + ">",
      bold: (value) => value,
    },
    () => undefined,
  );
  assert.equal(paint(line, visual, lines), line);
  assert.equal(
    paint(line, visual, lines, new Set([7])),
    "<mdLink>[paste #7 +11 lines]</mdLink> [paste #8 1200 chars]",
  );
  assert.equal(
    paint(line, visual, lines, new Set([8])),
    "[paste #7 +11 lines] <mdLink>[paste #8 1200 chars]</mdLink>",
  );
});

test("a focused live paste keeps the cursor off the label without moving its anchor", () => {
  const label = "[paste #7 +11 lines]";
  const text = "a " + label + " z";
  const row = "a " + CURSOR_MARKER + renderFakeCursor(label) + " z";
  const visual = { logicalLine: 0, startCol: 0, text };
  const paint = promptHighlighter(
    {
      fg: (_color, value) => "\x1b[36m" + value + "\x1b[39m",
      bold: (value) => value,
    },
    () => undefined,
  );
  const painted = paint(row, visual, [text], new Set([7]));
  assert.equal(
    painted,
    "a\x1b[7m \x1b[27m" + CURSOR_MARKER + "\x1b[36m" + label + "\x1b[39m z",
  );
  assert.equal(
    paint(row, visual, [text], new Set([7]), true),
    "a " + CURSOR_MARKER + "\x1b[36m" + label + "\x1b[39m z",
  );
  const edge =
    CURSOR_MARKER +
    "\x1b[36m\x1b[4m[\x1b[24m\x1b[39m\x1b[36m" +
    label.slice(1) +
    "\x1b[39m";
  for (const prefix of ["", "a", "a "]) {
    // The leading padding and a space on a previous wrapped row do not count as a gap.
    const wrapped = prefix.endsWith(" ");
    const logical = prefix + label;
    const visible = wrapped ? label : logical;
    const raw =
      "  " + (wrapped ? "" : prefix) + CURSOR_MARKER + renderFakeCursor(label);
    assert.equal(
      paint(
        raw,
        {
          logicalLine: 0,
          startCol: wrapped ? prefix.length : 0,
          text: visible,
        },
        [logical],
        new Set([7]),
      ),
      "  " + (wrapped ? "" : prefix) + edge,
    );
  }
  assert.equal(stripTerminalSequences(painted), text);
  assert.equal(visibleWidth(painted), visibleWidth(row));
  assert.equal(paint(row, visual, [text], new Set()), row);
});
