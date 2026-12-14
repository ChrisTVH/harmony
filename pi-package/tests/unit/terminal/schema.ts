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

test("isolated review requires a matching runtime and exact exposed file list", () => {
	const capability = { terminal_review_lifetime: "connection" };
	assert.equal(supportsTerminalReview(capability, true), false);
	assert.equal(supportsTerminalReview({ ...capability, terminal_isolation: "bubblewrap-v1" }, true), true);
	const plain = { shell: "sh" as const, tty: false, cwd: "/p", command: "cat note.txt", timeout_ms: 100 };
	const review = { shell: plain.shell, tty: plain.tty, cwd: plain.cwd, command: plain.command,
		timeout_ms: plain.timeout_ms, ticket: "ab-12-review-1" };
	const expected = { ...plain, isolatedFiles: ["note.txt"] };
	assert.throws(() => parseTerminalReview(review, expected), /No command was started/);
	assert.throws(() => parseTerminalReview({ ...review, isolation: { mode: "bubblewrap-v1", files: ["secret"] } }, expected));
	assert.doesNotThrow(() => parseTerminalReview({ ...review, isolation: { mode: "bubblewrap-v1", files: ["note.txt"] } }, expected));
});
