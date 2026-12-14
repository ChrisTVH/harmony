import assert from "node:assert/strict";
import { test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exactGrant, grantStore } from "../../../src/permissions/store.ts";

test("operator grants survive a new store, stay exact, and revoke immediately", () => {
	const home = mkdtempSync(join(tmpdir(), "harmony-grants-"));
	try {
		const project = join(home, "repo");
		mkdirSync(project);
		const actor = { project, profile: "primary" };
		const grant = exactGrant(actor, project, "list.page", ["docs", null, 1, "model-a"], "docs");
		assert.ok(grant);
		const store = grantStore(home);
		assert.equal(store.has(grant.key), false);
		store.save(grant.key, grant.label);
		store.save(grant.key, grant.label);
		const reopened = grantStore(home);
		assert.deepEqual(reopened.list(), [grant]);
		for (const [kind, profile, args] of [
			["list.page", "primary", ["docs", "after", 1, "model-a"]],
			["list.page", "primary", ["docs", null, 2, "model-a"]],
			["list.page", "primary", ["docs", null, 1, "model-b"]],
			["list.page", "secondary", ["docs", null, 1, "model-a"]],
			["read.text", "primary", ["docs", null, 1, "model-a"]],
		] as const) {
			const other = exactGrant({ project, profile }, project, kind, args, "docs");
			assert.ok(other);
			assert.equal(reopened.has(other.key), false);
		}
		renameSync(project, join(home, "old"));
		mkdirSync(project);
		const replacement = exactGrant(actor, project, "list.page", ["docs", null, 1, "model-a"], "docs");
		assert.ok(replacement);
		assert.equal(store.has(replacement.key), false);
		assert.equal(reopened.revoke(grant.key), true);
		assert.equal(store.has(grant.key), false);
	} finally { rmSync(home, { recursive: true, force: true }); }
});

test("operator storage refuses shared directories, symlinks, and invalid entries", () => {
	const home = mkdtempSync(join(tmpdir(), "harmony-grants-invalid-"));
	try {
		const store = grantStore(home);
		const key = "a".repeat(64);
		store.save(key, "test");
		const directory = join(home, ".pi", "harmony", "permissions");
		const file = join(directory, key);
		chmodSync(directory, 0o750);
		assert.throws(() => store.has(key));
		chmodSync(directory, 0o700);
		chmodSync(file, 0o644);
		assert.throws(() => store.has(key));
		rmSync(file);
		const target = join(home, "untouched");
		writeFileSync(target, "untouched");
		symlinkSync(target, file);
		assert.throws(() => store.has(key));
		assert.throws(() => store.save(key, "test"));
		assert.equal(store.revoke(key), true);
		writeFileSync(file, "{bad", { mode: 0o600 });
		assert.throws(() => store.has(key));
		writeFileSync(file, JSON.stringify({ key, label: "Unreadable", allow: true }));
		assert.throws(() => store.has(key));
		const other = "b".repeat(64);
		store.save(other, "valid");
		const entries = store.list();
		assert.ok(entries.some(entry => entry.key === key && entry.unreadable));
		assert.ok(entries.some(entry => entry.key === other && !entry.unreadable));
		assert.equal(store.revoke(other), true);
		assert.equal(store.revoke(key), true);
		assert.deepEqual(store.list(), []);
	} finally { rmSync(home, { recursive: true, force: true }); }
});
