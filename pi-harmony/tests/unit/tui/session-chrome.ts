import assert from "node:assert/strict";
import { test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  sessionFooterContext,
  sessionTitle,
} from "../../../src/tui/components/session-chrome.ts";

const theme = {
  fg: (_role: string, text: string) => text,
  bold: (text: string) => text,
};

test("session title and composer strip control characters and fit narrow terminals", () => {
  assert.equal(
    sessionTitle(theme, 60, "harmony", "main"),
    "▌ Project: harmony  ·  Branch: main",
  );
  assert.equal(sessionTitle(theme, 60, "harmony"), "▌ Project: harmony");
  assert.equal(
    sessionTitle(theme, 100, "harmony", "main", "Plan de migración"),
    "▌ Project: harmony  ·  Session: Plan de migración  ·  Branch: main",
  );
  assert.deepEqual(sessionFooterContext(theme, 115, "harmony", "luna • high"), [
    "Agent: harmony  ·  luna • high  ·  / commands  ·  @ reference  ·  $ attach",
  ]);
  for (const row of [
    sessionTitle(theme, 12, "hello\x1b\n" + "界".repeat(20)),
    ...sessionFooterContext(theme, 12, "\x07" + "界".repeat(20), "luna"),
  ]) {
    assert.doesNotMatch(row.replaceAll("\x1b[0m", ""), /[\p{Cc}\p{Cf}]/u);
    assert.ok(visibleWidth(row) <= 12);
  }
});
