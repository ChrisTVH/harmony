import assert from "node:assert/strict";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { createChildBrowser } from "../../../src/sessions/children/browser.ts";

const ESC = "\x1b";

function fixture(
  choose: (title: string, options: string[]) => string | undefined,
) {
  let branch = "branch-one";
  const reports: string[] = [];
  const ctx = {
    cwd: "/fixture",
    hasUI: true,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "owner",
      getSessionFile: () => "/fixture/primary.jsonl",
      getLeafId: () => branch,
    },
    ui: {
      async select(title: string, options: string[]) {
        return choose(title, options);
      },
      notify(text: string) {
        reports.push(text);
      },
    },
  } as unknown as ExtensionCommandContext;
  return {
    ctx,
    reports,
    changeBranch() {
      branch = "branch-two";
    },
  };
}

const makeRow = (id: string) => ({
  id,
  title: "Duplicate title",
  provider: "fixture",
  model: "reader",
  thinking: "off",
  round: 1,
  acknowledgmentId: id,
  acknowledgmentDigest: "1".repeat(64),
});

test("the child selector never opens unselected histories and escapes terminal control characters", async () => {
  const rows = [
    makeRow("00000000-0000-4000-8000-000000000001"),
    makeRow("00000000-0000-4000-8000-000000000002"),
  ];
  const read: string[] = [];
  let screens = 0;
  const { ctx } = fixture((title, options) => {
    screens++;
    if (screens === 1) {
      assert.match(title, /Current primary branch/);
      assert.notEqual(options[0], options[1]);
      return options[0];
    }
    assert.match(title, /Read-only/);
    if (screens === 2) {
      assert.match(title, /reply\\u\{1b\}.*\\u\{202e\}/u);
      assert.doesNotMatch(title, new RegExp(String.raw`[${ESC}\u202e]`, "u"));
      return "Next child";
    }
    assert.match(title, /00000002/);
    return "Close";
  });
  const browse = createChildBrowser("/fixture", {
    async listChildSessions() {
      return rows;
    },
    async openChildHistory(_ctx, _home, row) {
      read.push(row.id);
      assert.equal(
        row,
        rows.find((candidate) => candidate.id === row.id),
      );
      return [{ role: "assistant", content: "reply\u001b[2J\u202e" }];
    },
  });
  await browse(ctx);
  assert.equal(screens, 3);
  assert.deepEqual(
    read,
    rows.map((row) => row.id),
  );
});

test("a changed primary branch closes the picker without reading a child", async () => {
  const row = makeRow("00000000-0000-4000-8000-000000000001");
  const attempt = fixture((_title, options) => {
    attempt.changeBranch();
    return options[0];
  });
  await createChildBrowser("/fixture", {
    async listChildSessions() {
      return [row];
    },
    async openChildHistory() {
      assert.fail("the branch changed after listing");
    },
  })(attempt.ctx);
  assert.deepEqual(attempt.reports, []);
});
