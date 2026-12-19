import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import {
  annotateWebContext,
  SUMMARY_CONTEXT_NOTE,
  WEB_CONTEXT_NOTE,
} from "../../../src/web/shared/provenance.ts";

test("preserves source labels in the provider projection without modifying history", () => {
  const original: ContextEvent["messages"] = [
    { role: "user", content: "Read the reference.", timestamp: 0 },
    {
      role: "toolResult",
      toolName: "harmony_websearch",
      toolCallId: "web",
      content: [{ type: "text", text: "Reference title" }],
      isError: false,
      timestamp: 1,
    },
    {
      role: "compactionSummary",
      summary: "Boundary notes",
      tokensBefore: 123,
      timestamp: 2,
    },
    {
      role: "branchSummary",
      summary: "Imported branch notes",
      fromId: null,
      timestamp: 3,
    },
    {
      role: "toolResult",
      toolName: "harmony_read",
      toolCallId: "local",
      content: [{ type: "text", text: "local" }],
      isError: false,
      timestamp: 4,
    },
  ];
  const projected = annotateWebContext(original);
  assert.ok(projected);
  const restored = projected[1];
  assert.ok(restored?.role === "toolResult");
  const note = restored.content[0];
  assert.ok(note?.type === "text");
  assert.equal(note.text, WEB_CONTEXT_NOTE);
  for (const item of projected.slice(2, 4)) {
    assert.ok(
      item.role === "branchSummary" || item.role === "compactionSummary",
    );
    assert.match(item.summary, /^\[Harmony provenance\]/u);
    assert.ok(item.summary.startsWith(SUMMARY_CONTEXT_NOTE + "\n"));
  }
  assert.strictEqual(projected[0], original[0]);
  assert.strictEqual(projected[4], original[4]);
  assert.equal(annotateWebContext(projected), undefined);
  const summary = original[2];
  const web = original[1];
  assert.ok(summary?.role === "compactionSummary");
  assert.ok(web?.role === "toolResult");
  assert.equal(summary.summary, "Boundary notes");
  assert.equal(web.content.length, 1);
});
