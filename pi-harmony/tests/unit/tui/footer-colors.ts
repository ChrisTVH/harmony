import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatFooterStats } from "../../../src/tui/components/footer-colors.ts";

const roles: Record<string, number> = {
  dim: 90,
  muted: 37,
  text: 97,
  mdHeading: 33,
  success: 32,
  border: 34,
  accent: 35,
  warning: 93,
  error: 31,
};
const theme = {
  fg: (role: string, text: string) => `\x1b[${roles[role]}m${text}\x1b[39m`,
};
const row =
  "↑12k ↓765 R100k W5k CH98.5% $0.003 (sub) 4.6%/272k (auto)      (openai-codex) gpt-6-luna • high";

test("Footer clarifies Pi counters, estimated cost and model without changing values", () => {
  const lines = formatFooterStats(theme.fg("dim", row), 200, theme);
  assert.equal(lines.length, 1);
  const tinted = lines.join(" ");
  const text = stripVTControlCharacters(tinted);
  for (const label of [
    "Input 12k",
    "Output 765",
    "Cache 100k (98.5% hit)",
    "Cache written 5k",
    "Est. $0.003 (sub)",
    "Context 4.6%/272k (auto)",
    "(openai-codex) gpt-6-luna • high",
  ]) {
    assert.ok(text.includes(label), text);
  }
  assert.ok(tinted.includes(theme.fg("mdHeading", "$0.003")));
  assert.ok(tinted.includes(theme.fg("border", "gpt-6-luna")));
  assert.ok(tinted.includes(theme.fg("accent", "high")));
});

test("Footer wraps whole stats on smaller screens and keeps warning colors", () => {
  for (const width of [1, 20, 38, 75, 120]) {
    const lines = formatFooterStats(row, width, theme);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    if (width >= 38) {
      const text = lines.map(stripVTControlCharacters).join(" ");
      assert.match(text, /Cache 100k/);
      assert.match(text, /gpt-6-luna • high/);
    }
  }
  for (const role of ["warning", "error"] as const) {
    const warning = role === "warning" ? "70.0%" : "90.0%";
    const native = theme.fg("dim", theme.fg(role, warning + "/272k (auto)"));
    assert.ok(
      formatFooterStats(native, 100, theme)
        .join("")
        .includes(theme.fg(role, warning + "/272k")),
    );
  }
});

test("Footer labels unknown context but leaves unrecognized Pi rows unchanged", () => {
  assert.match(
    formatFooterStats("?/272k (auto)", 100, theme)
      .map(stripVTControlCharacters)
      .join(" "),
    /Context unknown \/ 272k/,
  );
  assert.deepEqual(formatFooterStats("context unknown", 100, theme), [
    "context unknown",
  ]);
});

test("Common stats fit with the model on a 115-column terminal", () => {
  const regular =
    "↑12k ↓765 R100k CH98.5% $0.003 (sub) 4.6%/272k (auto)    gpt-6-luna • high";
  const lines = formatFooterStats(regular, 115, theme);
  assert.equal(lines.length, 1);
  assert.ok(visibleWidth(lines[0]!) <= 115);
  assert.match(
    stripVTControlCharacters(lines[0]!),
    /Cache 100k \(98\.5% hit\).*Est\. \$0\.003 \(sub\)/u,
  );
});
