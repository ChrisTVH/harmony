import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, statfs, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FILE_BYTES, scratchCapacity, ScratchStore } from "../../../src/scratch/store.ts";

const root = "/tmp/harmony/";
async function fixture(use: (store: ScratchStore, directory: string) => Promise<void>) {
	const base = await mkdtemp(join(tmpdir(), "harmony-scratch-store-"));
	const directory = join(base, "scratch");
	const store = new ScratchStore(directory);
	try { await use(store, directory); }
	finally {
		await store.close();
		await rm(base, { recursive: true, force: true });
	}
}

test("scratch maps exact virtual file paths and stores no named payloads", async () => {
	await fixture(async (store, directory) => {
		for (const path of ["/tmp/not-scratch", root, root + "../escape", root + "/x", root + "a/./file",
			root + "a\\file", root + "file\n", root + ".env", root + "a\0b"]) {
			await assert.rejects(store.write(path, "fixture"), /exact file path/);
		}
		await store.write(root + "tests/sample.txt", "example");
		await assert.rejects(store.write(root + "tests", "collision"), /conflicts/);
		await assert.rejects(store.write(root + "tests/sample.txt/child", "collision"), /conflicts/);
		assert.equal(await store.read(root + "tests/sample.txt"), "example");
		assert.deepEqual(await readdir(directory), []);
	});
});

test("scratch checks actual free blocks and has no 128 KiB aggregate data cap", async () => {
	await fixture(async (store, directory) => {
		const text = "é".repeat(FILE_BYTES / 2);
		for (let i = 0; i < 9; ++i) await store.write(root + i, text);
		const info = await store.capacity();
		const fs = await statfs(directory, { bigint: true });
		assert.equal(info.files, 9);
		assert.ok(info.availableBytes !== null && info.availableBytes >= 0);
		assert.ok(Math.abs(info.availableBytes - Number(fs.bavail * fs.bsize)) < 32 * 1024 * 1024);
		await assert.rejects(store.write(root + "0", text + "x"), /16 KiB/);
		assert.equal(await store.read(root + "0"), text);
		assert.equal(await store.remove(root + "0"), true);
		assert.equal(await store.remove(root + "0"), false);
		await store.close();
		await assert.rejects(store.read(root + "1"), /closed/);
		const newArea = new ScratchStore(directory);
		try { await assert.rejects(newArea.read(root + "1"), /not found/); }
		finally { await newArea.close(); }
	});
});

test("scratch refuses a link root and does not resolve model paths on disk", async () => {
	await fixture(async (store, directory) => {
		const target = directory + "-outside";
		await mkdir(target, { mode: 0o700 });
		await symlink(target, directory);
		await assert.rejects(store.write(root + "fixture", "test input"));
		assert.deepEqual(await readdir(target), []);
	});
});

test("empty files are bounded by the number of open handles", async () => {
	await fixture(async store => {
		for (let i = 0; i < 32; ++i) await store.write(root + i, "");
		await assert.rejects(store.write(root + "32", ""), /too many open files/);
		await store.write(root + "0", "replace");
		assert.equal(await store.read(root + "0"), "replace");
	});
});

test("scratch warns based on available filesystem blocks instead of a fixed byte cap", () => {
	const fs = { bsize: 4096n, blocks: 10_000n };
	assert.deepEqual(scratchCapacity({ ...fs, bavail: 5000n }), { availableBytes: 20_480_000 });
	assert.match(scratchCapacity({ ...fs, bavail: 999n }).warning ?? "", /almost full/);
	assert.equal(scratchCapacity({ ...fs, bavail: 0n }).availableBytes, 0);
});

test("scope revocation before write or removal preserves the existing file", async () => {
	await fixture(async store => {
		const name = root + "owned";
		await store.write(name, "before");
		let checks = 0;
		await assert.rejects(store.write(name, "after", () => {
			if (++checks === 2) throw new Error("cancelled");
		}), /cancelled/);
		assert.equal(checks, 2);
		await assert.rejects(store.remove(name, () => { throw new Error("cancelled"); }), /cancelled/);
		assert.equal(await store.read(name), "before");
	});
});

test("scratch diagnostics keep only fixed safe messages and no auxiliary payload", async () => {
	const { safeScratchDiagnostic, sanitizeScratchError, ScratchError, SCRATCH_TOOL } = await import("../../../src/scratch/errors.ts");
	const result = { role: "toolResult", toolName: SCRATCH_TOOL, isError: true, details: {},
		content: [{ type: "text", text: new ScratchError("full").message }] };
	assert.equal(safeScratchDiagnostic(result), true);
	assert.equal(safeScratchDiagnostic({ ...result, details: { hidden: "fixture secret" } }), false);
	const internal = { ...result, content: [{ type: "text", text: "ENOSPC reading /tmp/synthetic-private" }] };
	assert.doesNotMatch(JSON.stringify(sanitizeScratchError(internal)), /synthetic-private/);
	assert.match(JSON.stringify(sanitizeScratchError(result)), /Not enough space/);
});

test("Terminal snapshots preserve exact selected inputs only, subject to size and freshness", async () => {
	await fixture(async store => {
		await store.write(root + "selected", "abc");
		await store.write(root + "ignored", "remaining local");
		const captured = await store.snapshot([root + "selected"]);
		assert.deepEqual(captured.items, [{ path: "selected", text: "abc" }]);
		assert.doesNotThrow(captured.assertCurrent);
		await store.write(root + "selected", "changed");
		assert.throws(captured.assertCurrent, /changed/);
		await store.write(root + "large", "a".repeat(8193));
		await assert.rejects(store.snapshot([root + "large"]), /8 KiB/);
		await assert.rejects(store.snapshot([root + "ignored", root + "ignored"]), /distinct/);
	});
});
