import assert from "node:assert/strict";
import { test } from "bun:test";
import { childReportRunner } from "../../../src/agents/coordination/runner.ts";
import { sealAssignment } from "../../../src/agents/coordination/assignment.ts";

test("child runner starts a fresh tool-free request to its exact dedicated route", async () => {
	const profile = { id: "child", revision: "one", instructions: "Extract the key fact.", url: "http://127.0.0.1:1234/v1/chat/completions", model: "child-model", bearer: "synthetic-key" };
	let sent = 0;
	const runner = childReportRunner(profile, async (endpoint, messages, _signal, tools) => {
		sent++;
		assert.equal(endpoint.model, profile.model);
		assert.deepEqual(tools, { read: false, question: false });
		assert.deepEqual(messages.map(message => message.role), ["system", "user"]);
		assert.match(JSON.stringify(messages), /approved snapshot/);
		assert.doesNotMatch(JSON.stringify(messages), /synthetic-key|parent-session|owner-route|bytes-hash/);
		return { kind: "answer", text: "Result" };
	});
	const owner = { session: "parent-session", branch: "parent-branch", recipient: "owner-route", workspaceRevision: "root:one", authorityRevision: "policy:one" };
	const assignment = sealAssignment({ child: "child", profileRevision: "one", recipient: runner.recipient, task: "Summarize", inputs: [
		{ resource: "notes.txt", text: "approved snapshot", revision: "bytes-hash" },
	] });
	const signal = new AbortController().signal;
	await assert.rejects(() => runner.run({ id: "attempt", owner, assignment: { ...assignment, recipient: "wrong-route" } }, signal), /no longer matches/);
	assert.equal(sent, 0);
	assert.equal(await runner.run({ id: "attempt", owner, assignment }, signal), "Result");
	assert.equal(sent, 1);
});
