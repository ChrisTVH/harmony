import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSecondaryRound, prepareSecondaryRound, protectChildParent, saveSecondaryRound, secondarySessionBinding } from "../../../src/agents/delegation/sessions.ts";

test.skipIf(process.platform !== "linux")("secondary checkpoints reject sibling branches and admit a round only once", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-secondary-branch-"));
	try {
		const manager = SessionManager.create(home, join(home, "pi"));
		const ctx = { sessionManager: manager };
		const pi = { appendEntry: (type: string, data?: unknown): void => { manager.appendCustomEntry(type, data); } };
		const root = manager.appendMessage({ role: "user", content: "Fixture", timestamp: 0 });
		const binding = await secondarySessionBinding(ctx, home, { worker: "fixture" }, "initial");
		const first = await prepareSecondaryRound(ctx, home, binding, undefined, "Saved fixture");
		await claimSecondaryRound(ctx, home, first);
		await saveSecondaryRound(pi, ctx, home, first, { task: "First", report: "Opaque report" }, "1".repeat(64), () => {});
		const checkpoint = manager.getLeafId();
		assert.ok(checkpoint);
		const valid = manager.appendCustomEntry("fixture-forward");
		await assert.rejects(prepareSecondaryRound(ctx, home, "0".repeat(64), first.sessionId, undefined), /approved scope/u);
		manager.branch(root);
		manager.appendCustomEntry("fixture-sibling");
		await assert.rejects(prepareSecondaryRound(ctx, home, binding, first.sessionId, undefined), /primary branch/u);
		manager.branch(valid);
		const rotated = await secondarySessionBinding(ctx, home, { worker: "fixture" }, "rotated");
		await assert.rejects(prepareSecondaryRound(ctx, home, rotated, first.sessionId, undefined), /approved scope/u);
		const a = await prepareSecondaryRound(ctx, home, binding, first.sessionId, undefined);
		const b = await prepareSecondaryRound(ctx, home, binding, first.sessionId, undefined);
		assert.deepEqual(a.previous, { task: "First", report: "Opaque report" });
		const results = await Promise.allSettled([claimSecondaryRound(ctx, home, a), claimSecondaryRound(ctx, home, b)]);
		assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
		await assert.rejects(prepareSecondaryRound(ctx, home, binding, first.sessionId, undefined), /already admitted/u);
		manager.branch(checkpoint);
		manager.appendCustomEntry("fork-after-checkpoint");
		await assert.rejects(prepareSecondaryRound(ctx, home, binding, first.sessionId, undefined), /branch fork/u);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== "linux")("secondary storage refuses stale primary journals and does not publish uncommitted reports", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-secondary-storage-"));
	try {
		const manager = SessionManager.create(home, join(home, "pi"));
		const ctx = { sessionManager: manager };
		manager.appendMessage({ role: "user", content: "Fixture", timestamp: 0 });
		const file = manager.getSessionFile();
		assert.ok(file);
		const binding = await secondarySessionBinding(ctx, home, { worker: "fixture" }, undefined);
		const round = await prepareSecondaryRound(ctx, home, binding, undefined, "Saved fixture");
		await claimSecondaryRound(ctx, home, round);
		const report = { task: "Task", report: "Private report" };
		const directory = join(home, ".pi", "harmony", "sessions", "secondary");
		await assert.rejects(saveSecondaryRound({ appendEntry: () => { throw new Error("Journal unavailable."); } },
			ctx, home, round, report, "1".repeat(64), () => {}), /Journal unavailable/u);
		assert.deepEqual((await readdir(directory)).sort(), [".binding-key", round.sessionId + ".1.claim"]);
		let current = true;
		await assert.rejects(saveSecondaryRound({ appendEntry: (type, data) => {
			manager.appendCustomEntry(type, data);
			current = false;
		} }, ctx, home, round, report, "1".repeat(64), () => {
			if (!current) throw new Error("Operator withdrew scope.");
		}), /withdrew scope/u);
		assert.deepEqual((await readdir(directory)).sort(), [".binding-key", round.sessionId + ".1.claim"]);
		await assert.rejects(prepareSecondaryRound(ctx, home, binding, round.sessionId, undefined), /Incomplete secondary checkpoint/u);
		const other = SessionManager.open(file);
		other.appendCustomEntry("fixture-progress");
		await assert.rejects(prepareSecondaryRound(ctx, home, binding, undefined, "Other task"), /changed outside/u);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== "linux")("a native child keeps its originating branch across later checkpoints", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-child-origin-"));
	try {
		const manager = SessionManager.create(home, join(home, "pi"));
		const ctx = { sessionManager: manager };
		const pi = { appendEntry: (type: string, data?: unknown): void => { manager.appendCustomEntry(type, data); } };
		const origin = manager.appendMessage({ role: "user", content: "Synthetic parent", timestamp: 0 });
		const binding = await secondarySessionBinding(ctx, home, { worker: "fixture" }, undefined);
		const pin = { provider: "fixture", model: "fixture", thinking: "off" as const };
		const native = { initial: pin, bind: () => binding };
		const context = { task: "Synthetic task", report: "Synthetic report" };
		const first = await prepareSecondaryRound(ctx, home, binding, undefined, "Native child", native);
		await claimSecondaryRound(ctx, home, first);
		protectChildParent(pi, ctx, first, () => {});
		await saveSecondaryRound(pi, ctx, home, first, context, "1".repeat(64), () => {}, "2".repeat(64));
		const second = await prepareSecondaryRound(ctx, home, [], first.sessionId, undefined, native);
		assert.equal(second.branchAnchor, origin);
		await claimSecondaryRound(ctx, home, second);
		await saveSecondaryRound(pi, ctx, home, second, context, "1".repeat(64), () => {}, "3".repeat(64));
		const tip = manager.getLeafId();
		assert.ok(tip);
		manager.branch(origin);
		manager.appendCustomEntry("fixture-sibling-after-child-origin");
		manager.branch(tip);
		await assert.rejects(prepareSecondaryRound(ctx, home, [], first.sessionId, undefined, native), /branch fork/u);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
