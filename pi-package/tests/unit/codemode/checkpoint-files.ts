import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "bun:test";
import { readCheckpointFile, writeOnce } from "../../../src/codemode/checkpoints/checkpoint-files.ts";
import { pruneContinuations } from "../../../src/codemode/continuations/continuation-retention.ts";

test.skipIf(process.platform !== "linux")("checkpoint publication does not replace a peer or create a second link", async () => {
	const path = await mkdtemp(join(tmpdir(), "harmony-records-"));
	try {
		const dir = await open(path);
		try {
			const contenders = await Promise.all(["first", "second"].map(value => writeOnce(dir, "record", value)));
			assert.equal(contenders.filter(Boolean).length, 1);
			assert.equal(await readCheckpointFile(dir, "record", 32, false), contenders[0] ? "first" : "second");
			assert.equal((await stat(join(path, "record", "data"))).nlink, 1);
			assert.deepEqual(await readdir(path), ["record"]);
			await writeFile(join(path, "legacy"), "old", { mode: 0o600 });
			assert.equal(await writeOnce(dir, "legacy", "new"), false);
			assert.equal(await readCheckpointFile(dir, "legacy", 32, false), "old");
		} finally { await dir.close(); }
	} finally { await rm(path, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("expired continuation directories free capacity without removing recent jobs", async () => {
	const path = await mkdtemp(join(tmpdir(), "harmony-retention-"));
	try {
		const now = Date.now() + 420_000;
		const expired = randomUUID(), fresh = randomUUID();
		await Promise.all([expired, fresh].map(id => mkdir(join(path, id), { mode: 0o700 })));
		await utimes(join(path, fresh), now / 1000, now / 1000);
		await mkdir(join(path, "unrelated"));
		const dir = await open(path);
		try { assert.equal(await pruneContinuations(dir, now), 1); }
		finally { await dir.close(); }
		assert.deepEqual((await readdir(path)).sort(), [fresh, "unrelated"].sort());
	} finally { await rm(path, { recursive: true, force: true }); }
});
