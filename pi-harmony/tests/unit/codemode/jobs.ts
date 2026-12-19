import assert from "node:assert/strict";
import { test } from "bun:test";
import { CodeModeJobs, type JobTicket } from "../../../src/codemode/jobs/jobs.ts";

const output = { content: [{ type: "text" as const, text: "response" }], details: {} };

test("Code Mode detaches on foreground expiry and consumes the result once", async () => {
	const jobs = new CodeModeJobs();
	const turn = new AbortController();
	const owner = {};
	const finish = Promise.withResolvers<void>();
	const notice = Promise.withResolvers<JobTicket>();
	const started = await jobs.start({
		owner, check: () => {}, waitMs: 1, background: false, turn: turn.signal,
		notice: notice.resolve,
		async run(signal) { await finish.promise; signal.throwIfAborted(); return output; },
	});
	assert.equal(started.kind, "background");
	if (started.kind !== "background") throw new Error("Expected a background ticket.");
	assert.equal(jobs.read(started.job.id, owner).job.state, "running");
	assert.deepEqual(jobs.summary(owner), { running: 1, completed: 0, failed: 0, cancelled: 0 });
	assert.deepEqual(jobs.summary({}), { running: 0, completed: 0, failed: 0, cancelled: 0 });
	assert.throws(() => jobs.read(started.job.id, {}), /No matching/u);
	assert.throws(() => jobs.cancel(started.job.id, {}), /No matching/u);
	turn.abort();
	finish.resolve();
	assert.equal((await notice.promise).state, "completed");
	assert.deepEqual(jobs.summary(owner), { running: 0, completed: 1, failed: 0, cancelled: 0 });
	assert.equal(jobs.read(started.job.id, owner).result, "response");
	assert.deepEqual(jobs.summary(owner), { running: 0, completed: 0, failed: 0, cancelled: 0 });
	assert.throws(() => jobs.read(started.job.id, owner), /No matching/u);
});

test("Code Mode cancels an explicit background job and clears old scope", async () => {
	const jobs = new CodeModeJobs();
	const notice = Promise.withResolvers<JobTicket>();
	const turn = new AbortController();
	const owner = {};
	let current = true;
	const finish = Promise.withResolvers<void>();
	const started = await jobs.start({
		owner, check() { if (!current) throw new Error("Stale scope"); }, notice: notice.resolve,
		background: true, waitMs: 500, turn: turn.signal,
		async run(signal) { await finish.promise; signal.throwIfAborted(); return output; },
	});
	if (started.kind !== "background") throw new Error("Expected a background ticket.");
	assert.equal(jobs.cancel(started.job.id, owner), true);
	finish.resolve();
	assert.equal((await notice.promise).state, "cancelled");
	assert.deepEqual(jobs.summary(owner), { running: 0, completed: 0, failed: 0, cancelled: 1 });
	current = false;
	assert.deepEqual(jobs.choices(), []);
	assert.throws(() => jobs.read(started.job.id, owner), /No matching/u);
});
