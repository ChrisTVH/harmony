import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewPages } from "../../../src/interaction/review.ts";
import type { InteractionContext } from "../../../src/interaction/lifecycle.ts";
import { primaryScopeNotice } from "../../../src/permissions/primary-context.ts";
import { exactGrant } from "../../../src/permissions/store.ts";
import { hasPolicyEnforcement, parsePolicyDecision } from "../../../src/permissions/schema.ts";

test("permissions reject malformed decisions and standing scopes", () => {
	const standing = { project: "/tmp", profile: "primary" };
	assert.deepEqual(parsePolicyDecision({ effect: "ask", standing }), { effect: "ask", standing });
	assert.deepEqual(parsePolicyDecision({ effect: "deny" }), { effect: "deny" });
	for (const invalid of [null, [], { effect: "yes" }, { effect: "allow", standing },
		{ effect: "ask", standing: null }, { effect: "ask", standing: { ...standing, project: "../tmp" } },
		{ effect: "ask", standing: { ...standing, action: "read" } }]) {
		assert.throws(() => parsePolicyDecision(invalid), /Invalid Harmony/);
	}
	assert.throws(() => exactGrant({ ...standing, project: 45 }, "/tmp", "question", ["operator"], "Questions"), /Invalid Harmony/);
	assert.equal(hasPolicyEnforcement({ permission_enforcement: ["backend-v1"] }), false);
	assert.equal(hasPolicyEnforcement({ permission_enforcement: "backend-v1", operations: [] }), true);
});

test("malformed and denied backend decisions never open a review", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "harmony-policy-boundary-"));
	const oldBinary = process.env.HARMONY_BIN;
	const oldPolicy = process.env.HARMONY_PERMISSION_RULES;
	const oldReply = process.env.HARMONY_FIXTURE_POLICY_REPLY;
	let prompts = 0;
	const ctx: InteractionContext = {
		cwd, hasUI: true, ui: { async select() { prompts++; return "Allow"; } },
	};
	try {
		const binary = join(cwd, "fixture");
		await writeFile(binary, `#!${process.execPath}
const { id } = JSON.parse(await Bun.stdin.text());
console.log(JSON.stringify({ id, status:"ok", result: JSON.parse(Bun.env.HARMONY_FIXTURE_POLICY_REPLY) }));
`, { mode: 0o700 });
		process.env.HARMONY_BIN = binary;
		process.env.HARMONY_PERMISSION_RULES = "{}";
		for (const result of [{ effect: "ask", standing: null }, { effect: "deny" },
			{ effect: "ask", standing: { project: cwd, profile: "primary" } }]) {
			process.env.HARMONY_FIXTURE_POLICY_REPLY = JSON.stringify(result);
			await assert.rejects(reviewPages(ctx, "Review", "Fixture", "Allow", undefined,
				{ action: "patch.apply", resources: ["fixture.txt"] }), /Invalid Harmony|blocked by|Unexpected Harmony/);
		}
		assert.equal(prompts, 0);
		process.env.HARMONY_FIXTURE_POLICY_REPLY = '{"effect":"ask"}';
		assert.equal(await reviewPages(ctx, "Review", "Fixture", "Allow", undefined,
			{ action: "patch.apply", resources: ["fixture.txt"] }), true);
		assert.equal(prompts, 1);
	} finally {
		if (oldBinary === undefined) delete process.env.HARMONY_BIN; else process.env.HARMONY_BIN = oldBinary;
		if (oldPolicy === undefined) delete process.env.HARMONY_PERMISSION_RULES; else process.env.HARMONY_PERMISSION_RULES = oldPolicy;
		if (oldReply === undefined) delete process.env.HARMONY_FIXTURE_POLICY_REPLY; else process.env.HARMONY_FIXTURE_POLICY_REPLY = oldReply;
		await rm(cwd, { recursive: true, force: true });
	}
});

test("a cross-project resume explains how to reopen without broadening permissions", () => {
	assert.match(primaryScopeNotice("/workspace/other/subdir", "/workspace/current"),
		/ outside the launch project.*"\/workspace\/other\/subdir"/u);
	assert.doesNotMatch(primaryScopeNotice("/workspace/current/subdir", "/workspace/current"), /outside/u);
	assert.doesNotMatch(primaryScopeNotice("/workspace/current", "/workspace/current"), /outside/u);
});
