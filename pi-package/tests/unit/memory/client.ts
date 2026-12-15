import assert from "node:assert/strict";
import { test } from "bun:test";
import { MemoryClient } from "../../../src/memory/client.ts";

test("older Memory backends can omit a logical path, but cannot supply a different topic path", async () => {
	const entries = [{ slot: "writing-format", value: "prose", updated_utc: "2026-12-15",
		revision: "1".repeat(32), source: "pi-operator", provenance: "stated" }];
	const legacy = { topic: "writing", name: "Writing", description: "Writing format and examples",
		aliases: ["prose", "redaccion"], updated_utc: "2026-12-15", size: Buffer.byteLength(JSON.stringify(entries)),
		sources: ["pi-operator"], revision: "2".repeat(32) };
	const client = new MemoryClient("/unused");
	client.request = async () => ({ base: [], index: [legacy] });
	assert.equal((await client.snapshot()).index[0]?.path, "memory/writing");
	client.request = async () => ({ entries, document: legacy });
	assert.equal((await client.topic("writing")).document?.path, "memory/writing");
	client.request = async () => ({ base: [], index: [{ ...legacy, path: "memory/workflow" }] });
	await assert.rejects(() => client.snapshot(), /Invalid Memory index/u);
	client.request = async () => ({ entries, document: { ...legacy, path: "memory/workflow" } });
	await assert.rejects(() => client.topic("writing"), /Invalid Memory document/u);
});
