import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  TERMINAL_STATUS_TOOL,
  workspaceQueryGroup,
} from "../../../src/interaction/workspace-query-group.ts";

test("a query group cannot stage two private terminal status results", () => {
  const group = workspaceQueryGroup();
  const status = (id: string) => ({
    id,
    name: TERMINAL_STATUS_TOOL,
    arguments: {},
  });
  const read = {
    id: "read",
    name: "harmony_read",
    arguments: { path: "README.md" },
  };
  assert.equal(group.capture([status("first"), read]), true);
  assert.equal(group.has("first"), true);
  assert.equal(group.capture([status("first"), status("second")]), false);
  assert.equal(group.has("first"), false);
  assert.equal(group.has("second"), false);
});
