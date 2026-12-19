import assert from "node:assert/strict";
import { test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  ASIDE_WIDTH,
  asideFits,
  renderAside,
  renderAsideFrame,
} from "../../../src/tui/aside/render.ts";

const ESC = "\x1b";

const theme = {
  bold: (text: string) => text,
  fg: (_color: string, text: string) => text,
};
const body = (row: string) =>
  row.startsWith("▌ ") ? row.slice(2).trimEnd() : row;

test("the aside does not occupy Alacritty's compact 115×35 window", () => {
  assert.equal(asideFits(115, 35), false);
  assert.equal(asideFits(120, 35), false);
  assert.equal(asideFits(121, 23), false);
  assert.equal(asideFits(121, 24), true);
});

test("the aside omits empty sections and fits to terminal cells", () => {
  assert.deepEqual(
    renderAside(theme, ASIDE_WIDTH, 24, [{ label: "Empty", rows: [] }]),
    [],
  );
  const lines = renderAside(theme, ASIDE_WIDTH, 24, [
    { label: "Empty", rows: [] },
    { label: "MCP\x1b[31m", rows: ["Photon " + "界".repeat(40)] },
    { label: "Code Mode", rows: ["Running"] },
  ]);
  assert.equal(lines.length, 24);
  assert.ok(lines.every((line) => visibleWidth(line) <= ASIDE_WIDTH));
  assert.match(lines.join("\n"), /Photon .+…/u);
  assert.match(lines.join("\n"), /Code Mode[\s\S]*Running/u);
  assert.doesNotMatch(
    lines.join("\n"),
    new RegExp(String.raw`Empty|MCP${ESC}\[31m`, "u"),
  );
});

test("the aside gives every section actual rows before reporting overflow", () => {
  const lines = renderAside(
    theme,
    ASIDE_WIDTH,
    24,
    Array.from({ length: 6 }, (_, index) => ({
      label: "Section " + index,
      rows: Array.from(
        { length: 8 },
        (_, item) => "Activity " + index + ":" + item,
      ),
    })),
  );
  for (let index = 0; index < 6; index++) {
    assert.ok(lines.some((row) => row.includes("Section " + index + " (+")));
    assert.ok(
      lines.some((row) => body(row).endsWith("Activity " + index + ":0")),
    );
  }
  assert.equal(lines.filter((line) => line.includes("Activity ")).length, 18);
});

test("plans, tasks and notes keep their own rows even when every section has more data", () => {
  const sections = [
    {
      label: "Knowledge",
      rows: [
        "2 plans · 1 active",
        "3 tasks · 1 in progress",
        "4 notes",
        "2 tasks completed",
      ],
    },
    ...Array.from({ length: 6 }, (_, index) => ({
      label: "Other " + index,
      rows: Array.from(
        { length: 4 },
        (_, offset) => "Value " + index + ":" + offset,
      ),
    })),
  ];
  for (const height of [24, 35]) {
    const rows = renderAside(theme, ASIDE_WIDTH, height, sections);
    for (const label of sections[0]!.rows.slice(0, 3))
      assert.ok(rows.some((row) => body(row).endsWith(label)));
    for (const section of sections)
      assert.ok(rows.some((row) => body(row).endsWith(section.rows[0]!)));
    if (height === 35) {
      for (const section of sections)
        for (const value of section.rows) {
          assert.ok(rows.some((row) => body(row).endsWith(value)));
        }
    }
  }
});

test("nine active sections keep a real pyramidal branch and all Knowledge totals at 24 rows", () => {
  const sections = [
    { label: "Knowledge", rows: ["2 plans", "3 tasks", "4 notes", "1 draft"] },
    ...Array.from({ length: 7 }, (_, index) => ({
      label: index === 6 ? "Skills" : "Other " + index,
      rows: Array.from(
        { length: 4 },
        (_, offset) => "Value " + index + ":" + offset,
      ),
    })),
    {
      label: "Secondary sessions",
      rows: [
        "2 secondary sessions",
        "Pyramidal",
        "├─ lead",
        "│  └─ followup",
        "└─ sibling",
      ],
    },
  ];
  const lines = renderAside(theme, ASIDE_WIDTH, 24, sections);
  for (const heading of [
    "Skills",
    "Secondary sessions",
    "2 plans",
    "3 tasks",
    "4 notes",
    "Pyramidal",
    "├─ lead",
  ]) {
    assert.ok(
      lines.some((row) => row.includes(heading)),
      heading,
    );
  }
  assert.ok(lines.every((line) => visibleWidth(line) <= ASIDE_WIDTH));
  const lead = lines.findIndex((row) => row.includes("├─ lead"));
  const child = lines.findIndex((row) => row.includes("│  └─ followup"));
  assert.ok(child === -1 || child > lead);
  assert.match(lines.join("\n"), /Secondary sessions \(\+2\)/u);
});

test("tree rows retain safe branch columns, reject orphans, and clip deep labels without erasing them", () => {
  const nested = Array.from(
    { length: 11 },
    (_, depth) =>
      "│  ".repeat(depth) +
      (depth === 10 ? "└─ FinalLongName\x1b[31m" : "├─ Layer " + depth),
  );
  const lines = renderAside(theme, ASIDE_WIDTH, 35, [
    {
      label: "Secondary sessions",
      rows: ["Pyramidal", "│  ├─ orphan", ...nested],
    },
  ]);
  assert.ok(lines.some((row) => body(row).endsWith("│  ├─ Layer 1")));
  assert.ok(
    lines.some((row) => row.includes("… │  ") && row.includes("└─ FinalLong")),
  );
  assert.ok(lines.every((line) => visibleWidth(line) <= ASIDE_WIDTH));
  assert.doesNotMatch(
    lines.join("\n"),
    new RegExp(String.raw`orphan|${ESC}\[31m`, "u"),
  );
});

test("aside cards are independently collapsible and headers retain the full 29-cell body width", () => {
  const detail = "123456789".repeat(3) + "!!";
  const sections = [
    { label: "Knowledge", rows: [detail] },
    { label: "Skills", rows: ["photon-edit", "photon-preview"] },
  ];
  const open = renderAsideFrame(theme, ASIDE_WIDTH, 24, sections, {
    hover: { label: "Skills", pulse: true },
  });
  assert.ok(open.lines.some((row) => row.includes("▌ ▼ Skills")));
  assert.ok(open.lines.some((row) => body(row) === detail));
  assert.ok(open.lines.filter(Boolean).every((row) => row.startsWith("▌ ")));
  const closed = renderAsideFrame(theme, ASIDE_WIDTH, 24, sections, {
    collapsed: new Set(["Skills"]),
  });
  assert.ok(closed.lines.some((row) => row.includes("▌ ▸ Skills")));
  assert.ok(!closed.lines.some((row) => row.includes("photon-")));
  assert.ok(closed.lines.some((row) => body(row) === detail));
  for (const [row, label] of closed.headings)
    assert.ok(closed.lines[row]?.includes(label));
  assert.ok(closed.lines.every((row) => visibleWidth(row) <= ASIDE_WIDTH));
});

test("every card uses the session accent rail without adding a colored background", () => {
  const accent = "\x1b[38;5;135m";
  const styled = {
    bold: (text: string) => text,
    fg: (color: string, text: string) =>
      color === "accent" ? accent + text + "\x1b[39m" : text,
  };
  const rows = renderAside(
    styled,
    ASIDE_WIDTH,
    24,
    [
      { label: "Knowledge", rows: ["3 tasks"] },
      { label: "Skills", rows: ["one skill"] },
    ],
    { collapsed: new Set(["Skills"]) },
  );
  assert.equal(rows.filter(Boolean).length, 3);
  assert.ok(
    rows.filter(Boolean).every((row) => row.startsWith(accent + "▌\x1b[39m ")),
  );
  assert.doesNotMatch(
    rows.join("\n"),
    new RegExp(String.raw`[╭╮╰╯┌┐└┘]|${ESC}\[(?:4[0-9]|10[0-7])`, "u"),
  );
});
