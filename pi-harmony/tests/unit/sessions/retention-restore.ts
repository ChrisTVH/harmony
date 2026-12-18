import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "bun:test";
import { listRestoreCandidates, restoreSession, validArchiveName } from "../../../src/sessions/retention/restore.ts";

const original = "2026-12-10T12-00-00-000Z_fixture.jsonl";
const archived = "1796913600000_" + original + ".gz";
const active = { id: "open", filename: "2026-12-10T12-00-00-000Z_open.jsonl" };
const row = (id = "fixture", extra = {}) => JSON.stringify({ type: "session", version: 3, id, cwd: "/tmp", ...extra }) + "\n";
const bytes = row() + '{"type":"custom","data":"synthetic ñ"}\n';
const live = () => true;

async function fixture(testCase: (home: string, root: string, dir: string) => Promise<void>) {
	const home = await mkdtemp(join(tmpdir(), "harmony-restore-"));
	const root = join(home, ".pi", "harmony", "sessions"), dir = join(root, "archived");
	try {
		await mkdir(dir, { mode: 0o700, recursive: true });
		await testCase(home, root, dir);
	} finally { await rm(home, { force: true, recursive: true }); }
}

test("restore publishes a private exact transcript with a fresh timestamp before consuming the archive", async () => {
	await fixture(async (home, root, dir) => {
		const openedAt = Date.now();
		await writeFile(join(dir, archived), gzipSync(bytes), { mode: 0o600 });
		await symlink(join(dir, archived), join(dir, "1796913600001_" + original + ".gz"));
		const { entries } = await listRestoreCandidates(home);
		assert.equal(entries.length, 1);
		const candidate = entries[0]!;
		assert.equal(await restoreSession(home, candidate, active, () => false), "changed");
		assert.deepEqual(await readdir(root), ["archived"]);
		assert.equal(await restoreSession(home, candidate, active, live), "restored");
		assert.equal(await readFile(join(root, original), "utf8"), bytes);
		assert.equal((await lstat(join(root, original))).mode & 0o777, 0o600);
		assert.ok((await lstat(join(root, original))).mtimeMs >= openedAt - 1);
		assert.ok(!existsSync(join(dir, archived)));
		assert.ok(!validArchiveName("../" + archived));
		assert.ok(!validArchiveName(archived + "\n"));
	});
});

test("restore refuses corrupt, mismatched, stale or duplicate sessions and never overwrites", async () => {
	await fixture(async (home, root, dir) => {
		const copy = join(dir, archived);
		for (const data of [gzipSync(bytes).subarray(0, 20), gzipSync(row("other")), gzipSync(row("fixture", { version: 999 }))]) {
			await writeFile(copy, data, { mode: 0o600 });
			const { entries: [candidate] } = await listRestoreCandidates(home, archived);
			assert.ok(candidate);
			assert.equal(await restoreSession(home, candidate, active, live), "invalid");
			assert.deepEqual(await readFile(copy), data);
		}
		await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
		let { entries: [selected] } = await listRestoreCandidates(home, archived);
		assert.ok(selected);
		await writeFile(copy, gzipSync(bytes + "late update"), { mode: 0o600 });
		assert.equal(await restoreSession(home, selected, active, live), "changed");
		({ entries: [selected] } = await listRestoreCandidates(home, archived));
		assert.ok(selected);
		const alternate = join(root, "alternate.jsonl");
		await writeFile(alternate, row(), { mode: 0o600 });
		assert.equal(await restoreSession(home, selected, active, live), "conflict");
		await writeFile(join(root, original), "newer content", { mode: 0o600 });
		assert.equal(await restoreSession(home, selected, active, live), "conflict");
		assert.equal(await readFile(join(root, original), "utf8"), "newer content");
	});
});

test("archive picker and exact filenames respect the current project", async () => {
	await fixture(async (home, _root, dir) => {
		await writeFile(join(dir, archived), gzipSync(bytes), { mode: 0o600 });
		const scope = { cwd: "/another-project", current: live };
		assert.deepEqual((await listRestoreCandidates(home, undefined, scope)).entries, []);
		assert.deepEqual((await listRestoreCandidates(home, archived, scope)).entries, []);
		const { entries: [selected] } = await listRestoreCandidates(home, archived, { cwd: "/tmp", current: live });
		assert.ok(selected);
		assert.equal(await restoreSession(home, selected, active, live, scope.cwd), "invalid");
		assert.deepEqual(await readdir(dir), [archived]);
	});
});

test("restore interrupted after publication keeps the gzip for recovery", async () => {
	await fixture(async (home, root, dir) => {
		const copy = join(dir, archived);
		await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
		const { entries: [candidate] } = await listRestoreCandidates(home);
		assert.ok(candidate);
		assert.equal(await restoreSession(home, candidate, active, () => !existsSync(join(root, original))), "archive-unconfirmed");
		assert.equal(await readFile(join(root, original), "utf8"), bytes);
		assert.deepEqual(await readFile(copy), gzipSync(bytes));
	});
});

test("restore revalidates alternative filenames immediately before publication", async () => {
	await fixture(async (home, root, dir) => {
		const copy = join(dir, archived);
		const replacement = join(root, "different-name.jsonl");
		await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
		const { entries: [candidate] } = await listRestoreCandidates(home);
		assert.ok(candidate);
		const current = () => {
			if (!existsSync(replacement) && readdirSync(root).some(name => name.startsWith(".restore-"))) {
				writeFileSync(replacement, row(), { mode: 0o600 });
			}
			return true;
		};
		assert.equal(await restoreSession(home, candidate, active, current), "conflict");
		assert.ok(!existsSync(join(root, original)));
		assert.equal(await readFile(replacement, "utf8"), row());
		assert.deepEqual(await readFile(copy), gzipSync(bytes));
	});
});
