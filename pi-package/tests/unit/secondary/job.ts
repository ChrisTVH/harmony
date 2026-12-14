import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseAgentDefinition, requireSecondary } from "../../../src/agents/definition.ts";
import { secondaryEndpoint, secondarySelection, selectSecondary } from "../../../src/secondary/config.ts";
import { SecondaryJob } from "../../../src/secondary/job.ts";
import { parseReply, type ToolCall } from "../../../src/secondary/provider.ts";

const definition = requireSecondary(parseAgentDefinition("reader", "---\nrole: secondary\nname: Reviewer\ndescription: Review approved evidence.\n---\nReview evidence."));
const endpoint = secondaryEndpoint({ HARMONY_SECONDARY_ENDPOINT: "http://127.0.0.1:1234/v1/chat/completions", HARMONY_SECONDARY_MODEL: "fixture" });
const owner = { manager: {}, cwd: "/fixture", model: { api: "openai-completions", provider: "fixture", id: "primary", baseUrl: "http://127.0.0.1:1" } };
const make = (mayAsk = true) => new SecondaryJob("fixture", owner, endpoint, definition, "Review the note", [{ path: "public.txt", text: "fixture snapshot" }], mayAsk);

test("secondary accepts only a dedicated endpoint, Markdown profile and fixed operations", () => {
	assert.throws(() => secondaryEndpoint({ HARMONY_SECONDARY_ENDPOINT: "http://example.org/v1/chat/completions", HARMONY_SECONDARY_MODEL: "fixture" }));
	assert.throws(() => secondaryEndpoint({ HARMONY_SECONDARY_ENDPOINT: "https://worker.example/v1/chat/completions?token=sample", HARMONY_SECONDARY_MODEL: "fixture" }));
	assert.throws(() => parseAgentDefinition("../outside", "---\nrole: secondary\nname: Reviewer\n---\nReview."));
	assert.throws(() => parseReply({ choices: [{ finish_reason: "tool_calls", message: {
		role: "assistant", content: null, tool_calls: [{ id: "wrong", type: "function", function: { name: "write", arguments: "{}" } }],
	} }] }));
});

test("secondary pauses for an answer and releases captured input when it completes", async () => {
	const job = make();
	const token = new AbortController();
	const question: ToolCall = { id: "q", type: "function", function: { name: "ask_operator", arguments: '{"question":"Which case?"}' } };
	assert.equal((await job.wait(token.signal, async () => ({ kind: "question", call: question, question: "Which case?" }))).kind, "awaiting_operator");
	assert.equal(job.question(), "Which case?");
	await job.wait(token.signal, async () => { assert.fail("a paused job cannot call a provider"); });
	job.resume("The public case");
	assert.deepEqual(await job.wait(token.signal, async (_endpoint, messages) => {
		assert.match(JSON.stringify(messages), /The public case/);
		return { kind: "answer", text: "Verified" };
	}), { kind: "completed", text: "Verified" });
	await assert.rejects(job.wait(token.signal), /not available/);
});

test("cancelling a running secondary aborts its request and discards late results", async () => {
	const job = make();
	const started = Promise.withResolvers<void>();
	const finished = job.wait(new AbortController().signal, async (_endpoint, _messages, signal) => {
		started.resolve();
		await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
		return { kind: "answer", text: "late" };
	});
	const denial = assert.rejects(finished, /cancelled/);
	await started.promise;
	job.close();
	await denial;
});

test("secondary cannot read a snapshot index that the operator did not approve", async () => {
	const job = make();
	const call: ToolCall = { id: "r", type: "function", function: { name: "read_snapshot", arguments: '{"index":2}' } };
	await assert.rejects(job.wait(new AbortController().signal, async () => ({ kind: "read", index: 2, call })), /without a usable answer/);
});

test("selectable profiles keep file and question permissions independent of agent instructions", () => {
	const raw = JSON.stringify([
		{ id: "reviewer", files: ["src/main.rs"], question: true },
		{ id: "triage", files: [], question: false },
	]);
	const selection = secondarySelection(raw, undefined);
	assert.ok(selection);
	assert.deepEqual(selectSecondary(selection, "reviewer", ["src/main.rs"]), { id: "reviewer", question: true });
	assert.deepEqual(selectSecondary(selection, "triage", []), { id: "triage", question: false });
	assert.throws(() => selectSecondary(selection, "triage", ["src/main.rs"]));
	assert.throws(() => selectSecondary(selection, "reviewer", ["src/./main.rs"]));
	assert.throws(() => selectSecondary(selection, "unconfigured", []));
	assert.throws(() => selectSecondary(selection, undefined, []));
	assert.equal(secondarySelection(raw, "reader"), undefined);
	for (const malformed of [
		"[", "[]", '[{"id":"triage","files":["../private"],"question":false}]',
		'[{"id":"triage","files":[],"question":false,"write":true}]',
		'[{"id":"triage","files":[],"question":false},{"id":"triage","files":[],"question":true}]',
	]) assert.equal(secondarySelection(malformed, undefined), undefined);

	const legacy = secondarySelection(undefined, "reader");
	assert.ok(legacy);
	assert.deepEqual(selectSecondary(legacy, undefined, ["note.txt"]), { id: "reader", question: true });
	assert.throws(() => selectSecondary(legacy, "triage", []));
});

test("secondary refuses a question from a provider when the profile disallows it", async () => {
	const job = make(false);
	const call: ToolCall = { id: "q", type: "function", function: { name: "ask_operator", arguments: '{"question":"Which case?"}' } };
	await assert.rejects(job.wait(new AbortController().signal, async (_endpoint, _messages, _signal, available) => {
		assert.deepEqual(available, { read: true, question: false });
		return { kind: "question", call, question: "Which case?" };
	}), /without a usable answer/);
	assert.throws(() => job.question(), /not waiting/);
});

test("revocation between provider replies closes the job before additional disclosure", async () => {
	const job = make();
	const signal = new AbortController().signal;
	const call: ToolCall = { id: "r", type: "function", function: { name: "read_snapshot", arguments: '{"index":1}' } };
	let calls = 0;
	let revoked = false;
	await assert.rejects(job.wait(signal, async (_endpoint, messages) => {
		calls++;
		assert.doesNotMatch(JSON.stringify(messages), /fixture snapshot/);
		revoked = true;
		return { kind: "read", index: 1, call };
	}, () => {
		if (revoked) throw new Error("Revoked");
	}), /without a usable answer/);
	assert.equal(calls, 1);
	await assert.rejects(job.wait(signal), /not available/);
});

test("a JSON check cannot touch an unapproved snapshot index", async () => {
	const job = new SecondaryJob("fixture", owner, endpoint, definition, "Check a snapshot",
		[{ path: "public.txt", text: "{}" }, { path: "other.txt", text: "{}" }], false,
		{ kind: "analysis" }, undefined, [1]);
	const call: ToolCall = { id: "json", type: "function", function: { name: "check_snapshot_json", arguments: '{"index":2}' } };
	await assert.rejects(job.wait(new AbortController().signal, async (_endpoint, _messages, _signal, available) => {
		assert.equal(available.jsonCheck, true);
		return { kind: "json-check", index: 2, call };
	}, undefined, async () => assert.fail("an unapproved index cannot reach the checker")), /without a usable answer/);
});

test("revocation after JSON validation withholds the receipt from the worker", async () => {
	const job = new SecondaryJob("fixture", owner, endpoint, definition, "Check a snapshot",
		[{ path: "public.txt", text: "{}" }], false, { kind: "analysis" }, undefined, [1]);
	const call: ToolCall = { id: "json", type: "function", function: { name: "check_snapshot_json", arguments: '{"index":1}' } };
	let revoked = false;
	let turns = 0;
	const signal = new AbortController().signal;
	await assert.rejects(job.wait(signal, async () => {
		turns++;
		return { kind: "json-check", index: 1, call };
	}, () => {
		if (revoked) throw new Error("Revoked");
	}, async (index, file) => {
		assert.equal(index, 1);
		assert.equal(file.text, "{}");
		revoked = true;
		return { check: "json.syntax", version: 1, index, input_digest: "fixture", result: { status: "valid" } };
	}), /without a usable answer/);
	assert.equal(turns, 1);
	await assert.rejects(job.wait(signal), /not available/);
});

test("JSON-only evidence cannot be read even when other snapshots are readable", async () => {
	const job = new SecondaryJob("fixture", owner, endpoint, definition, "Use the authorized check",
		[{ path: "private.json", text: '{"marker":"local-only"}', disclose: false }, { path: "public.txt", text: "readable" }],
		false, { kind: "analysis" }, undefined, [1]);
	const call: ToolCall = { id: "read", type: "function", function: { name: "read_snapshot", arguments: '{"index":1}' } };
	let calls = 0;
	await assert.rejects(job.wait(new AbortController().signal, async (_endpoint, messages, _signal, available) => {
		calls++;
		assert.equal(available.read, true);
		assert.equal(available.jsonCheck, true);
		assert.doesNotMatch(JSON.stringify(messages), /local-only/);
		return { kind: "read", index: 1, call };
	}, undefined, async () => assert.fail("read cannot invoke a validation")), /without a usable answer/);
	assert.equal(calls, 1);
});

test("the last model turn exposes no tools and never starts a JSON check", async () => {
	const job = new SecondaryJob("fixture", owner, endpoint, definition, "Finish within budget",
		[{ path: "public.json", text: "{}" }], true, { kind: "analysis" }, undefined, [1]);
	let calls = 0;
	await assert.rejects(job.wait(new AbortController().signal, async (_endpoint, _messages, _signal, available) => {
		calls++;
		const last = calls === 6;
		assert.deepEqual(available, last ? { read: false, question: false } : { read: true, question: true, jsonCheck: true });
		const call: ToolCall = { id: "turn-" + calls, type: "function", function: {
			name: last ? "check_snapshot_json" : "read_snapshot", arguments: '{"index":1}',
		} };
		return { kind: last ? "json-check" : "read", index: 1, call };
	}, undefined, async () => assert.fail("no check may run without a continuation turn")), /without a usable answer/);
	assert.equal(calls, 6);
});

test("a secondary configured for one step receives a final-only request and cannot run a requested tool", async () => {
	assert.throws(() => new SecondaryJob("fixture", owner, endpoint, definition, "Out of budget",
		[], false, undefined, undefined, [], undefined, { maxSteps: 7 }), /one and six/);
	const job = new SecondaryJob("fixture", owner, endpoint, definition, "Return a final answer",
		[{ path: "public.txt", text: "fixture evidence" }], true, { kind: "analysis" }, undefined, [], undefined,
		{ maxSteps: 1 });
	let calls = 0;
	await assert.rejects(job.wait(new AbortController().signal, async (_endpoint, _messages, _signal, available) => {
		calls++;
		assert.deepEqual(available, { read: false, question: false });
		return {
			kind: "read", index: 1, call: { id: "last", type: "function", function: { name: "read_snapshot", arguments: '{"index":1}' } },
		};
	}), /without a usable answer/);
	assert.equal(calls, 1);
});
