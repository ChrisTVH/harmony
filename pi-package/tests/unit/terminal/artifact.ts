import assert from "node:assert/strict";
import { test } from "bun:test";
import { collectScratchArtifact } from "../../../src/terminal/artifact.ts";
import { TerminalClient } from "../../../src/terminal/client.ts";

const session_id = "a-b-1";
const started = { session_id, state: "exited", exit_code: 0, signal: null, output: "mixed output",
	more_output: false, dropped_bytes: 0, bytes_written: 0, input_status: "none", bytes_accepted: 0,
	pending_input_bytes: 0, discarded_input_bytes: 0 } as const;
const destination = "/tmp/harmony/result.txt";
const check = () => {};

test("only a complete successful session can publish captured stdout", async () => {
	let saved: string | undefined;
	const fixture = (exit_code: number) => ({
		async request(operation: string) {
			if (operation === "terminal.status") return { session_id, state: "exited", exit_code, signal: null };
			return { session_id, status: "ready", text: "synthetic text" };
		},
	});
	const save = async (text: string) => { saved = text; };
	await assert.rejects(collectScratchArtifact(fixture(1), started, destination, save, 1, check), /did not match/);
	assert.equal(saved, undefined);
	const result = await collectScratchArtifact(fixture(0), started, destination, save, 1, check);
	assert.equal(saved, "synthetic text");
	assert.deepEqual(result.receipt, { path: destination, status: "saved" });
	assert.ok("output" in result.result);
	assert.equal(result.result.output, "");
});

test("failed preparation discards an allocated ticket without running it", async () => {
	const calls: string[] = [];
	class Fixture extends TerminalClient {
		override async request(operation: string, params: unknown): Promise<unknown> {
			calls.push(operation);
			if (operation === "terminal.prepare") return {
				cwd: "/work", command: "different command", shell: "sh", tty: false,
				timeout_ms: 100, ticket: "a-b-review-7",
			};
			assert.deepEqual(params, { ticket: "a-b-review-7" });
			return { discarded: true };
		}
	}
	await assert.rejects(new Fixture("/work", "/work").prepareReviewed({}, {
		cwd: "/work", command: "expected command", shell: "sh", tty: false, timeout_ms: 100,
	}, check), /No command was started/);
	assert.deepEqual(calls, ["terminal.prepare", "terminal.discard_prepared"]);
});
