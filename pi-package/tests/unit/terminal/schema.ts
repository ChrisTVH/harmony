import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseTerminalResult, parseTerminalReview, supportsTerminalReview } from "../../../src/terminal/schema.ts";

test("terminal control acknowledgments match the expected review and session", () => {
	const expected = { cwd: "/work", command: "printf fixture", shell: "sh", tty: false, timeout_ms: 100 } as const;
	const review = { ...expected, ticket: "a-b-review-1" };
	assert.deepEqual(parseTerminalReview(review, expected), review);
	assert.throws(() => parseTerminalReview({ ...review, cwd: "/different" }, expected), /No command was started/);
	assert.throws(() => parseTerminalReview({ ...review, shell: "bash" }, expected), /No command was started/);
	assert.equal(supportsTerminalReview({ terminal_review_lifetime: "connection" }), true);
	assert.equal(supportsTerminalReview({ terminal_review_lifetime: true }), false);

	const session = { session_id: "a-b-2", state: "running" };
	const redacted = { ...session, output_redacted: true };
	assert.deepEqual(parseTerminalResult(redacted, 0, "a-b-2"), redacted);
	assert.throws(() => parseTerminalResult({ ...redacted, output: "not authorized" }, 0), /outcome is unknown/);
	assert.throws(() => parseTerminalResult(redacted, 0, "a-b-3"), /outcome is unknown/);

	const snapshot = { ...session, exit_code: null, signal: null, output: "", more_output: false, dropped_bytes: 0,
		bytes_written: 1, input_status: "queued", bytes_accepted: 4, pending_input_bytes: 3, discarded_input_bytes: 0 };
	assert.deepEqual(parseTerminalResult(snapshot, 4, "a-b-2"), snapshot);
	assert.throws(() => parseTerminalResult(snapshot, 5), /outcome is unknown/);
	assert.throws(() => parseTerminalResult({ ...snapshot, bytes_written: 5 }, 4), /outcome is unknown/);
	assert.throws(() => parseTerminalResult({ ...snapshot, state: "unknown" }, 4), /outcome is unknown/);
});
