import assert from "node:assert/strict";
import { test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { harmonyStartupHeader } from "../../../src/tui/components/startup-header.ts";

const theme = {
  fg: (_role: string, content: string) => content,
  bold: (content: string) => content,
};
const keys = {
  getKeys(binding: string) {
    return binding === "app.tools.expand"
      ? (["ctrl+g"] as const)
      : binding === "app.model.select"
        ? (["ctrl+l"] as const)
        : ([] as const);
  },
};

test("Harmony header keeps the supplied Pi version and operator keybindings", () => {
  const header = harmonyStartupHeader(
    theme,
    theme,
    { getKeys: (key) => [...keys.getKeys(key)] },
    "1.23.4",
    true,
  );
  const compact = header.render(100).join("\n");
  assert.match(compact, /█▄█ {2}Harmony · Pi v1\.23\.4/);
  assert.match(compact, /ctrl\+g more/);
  assert.match(compact, /startup help and loaded resources/);
  assert.doesNotMatch(compact, /ctrl\+o|select model/);
  header.setExpanded(true);
  const expanded = header.render(100).join("\n");
  assert.match(expanded, /ctrl\+l select model/);
  assert.match(expanded, /ctrl\+g less/);
  assert.doesNotMatch(expanded, /Press ctrl\+g/);
});

test("classic startup help remains available when both versions are shown in the footer", () => {
  const header = harmonyStartupHeader(
    theme,
    theme,
    { getKeys: (key) => [...keys.getKeys(key)] },
    "1.23.4",
    false,
  );
  const rows = header.render(100, { showVersion: false, compactIntro: true });
  assert.equal(rows[0]?.trim(), "█▄█  Harmony");
  assert.match(rows.join("\n"), /ctrl\+g more/u);
  assert.match(rows.join("\n"), /Press ctrl\+g for startup help\./u);
  assert.ok(
    header.render(24, { showVersion: false, compactIntro: true }).length <= 3,
  );
  assert.doesNotMatch(rows.join("\n"), /Pi v1\.23\.4/u);
});

test("Startup header wraps hints and respects narrow terminal widths", () => {
  const header = harmonyStartupHeader(
    theme,
    theme,
    { getKeys: (key) => [...keys.getKeys(key)] },
    "1.23.4",
    false,
  );
  for (const width of [0, 1, 9, 12, 24, 40, 80]) {
    assert.ok(
      header.render(width).every((line) => visibleWidth(line) <= width),
    );
  }
});

test("Global guidance and role-ordered agent inventory stay separate and bounded", () => {
  const header = harmonyStartupHeader(
    theme,
    theme,
    { getKeys: (key) => [...keys.getKeys(key)] },
    "1.23.4",
    true,
    {
      guidance: [
        { file: "AGENTS.md", secondaryOnly: false },
        { file: "secondary-behavior.md", secondaryOnly: true },
      ],
      agents: [
        {
          id: "analyst",
          role: "secondary",
          name: "Analyst",
          description: "Read-only analysis.",
        },
        {
          id: "harmony",
          role: "primary",
          name: "Harmony",
          description: "Default primary.",
        },
      ],
      selected: "harmony",
      limited: false,
    },
  );
  const compact = header.render(100).join("\n");
  assert.match(compact, /\[Global Guidance\]/);
  assert.match(
    compact,
    /Primary: harmony \(selected\)\n {2}Secondary: analyst/,
  );
  assert.doesNotMatch(compact, /Read-only analysis/);
  header.setExpanded(true);
  assert.match(
    header.render(100).join("\n"),
    /secondary-behavior\.md \(secondary only\)/,
  );
  assert.match(header.render(100).join("\n"), /Read-only analysis/);
  assert.ok(header.render(24).every((line) => visibleWidth(line) <= 24));
});

test("compact startup expands Harmony inventory in the scrollable body, without repeating a pinned intro", () => {
  const header = harmonyStartupHeader(
    theme,
    theme,
    { getKeys: (key) => [...keys.getKeys(key)] },
    "1.23.4",
    false,
    {
      guidance: [{ file: "AGENTS.md", secondaryOnly: false }],
      agents: [
        {
          id: "harmony",
          role: "primary",
          name: "Harmony",
          description: "Default primary.",
        },
      ],
      selected: "harmony",
      limited: false,
    },
  );
  assert.deepEqual(header.renderCompactBody(34, true, false), []);
  const expanded = header.renderCompactBody(34, true, true).join("\n");
  assert.match(expanded, /\[Global Guidance\]\n {2}AGENTS\.md/);
  assert.match(expanded, /\[Agents\]\n {2}Primary/);
  assert.doesNotMatch(expanded, /█▄█|Pi v1\.23\.4/);
  const unpinned = header.renderCompactBody(34, false, true).join("\n");
  assert.match(unpinned, /█▄█ {2}Harmony/);
  assert.ok(unpinned.endsWith(expanded));
  assert.doesNotMatch(
    header.renderCompactBody(34, false, false).join("\n"),
    /\[Global Guidance\]/,
  );
});
