import assert from "node:assert/strict";
import { test } from "bun:test";
import { ORCHESTRATION_TOOL, SOLITARY_CALL_REQUIRED } from "../../../src/agents/coordination/contract.ts";
import { restrictPrimaryResult } from "../../../src/agents/coordination/delivery.ts";

test("the fixed call-shape diagnostic is visible, while unrelated errors remain redacted", () => {
	const safe = { role: "toolResult", toolName: ORCHESTRATION_TOOL, isError: true, details: {},
		content: [{ type: "text", text: SOLITARY_CALL_REQUIRED }] };
	assert.equal(restrictPrimaryResult(safe), false);
	assert.equal(restrictPrimaryResult({ ...safe, content: [{ type: "text", text: "private diagnostic" }] }), true);
	assert.equal(restrictPrimaryResult({ ...safe, details: { private: "metadata" } }), true);
	assert.equal(restrictPrimaryResult({ ...safe, isError: false }), true);
});
