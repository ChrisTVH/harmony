import assert from "node:assert/strict";
import { test } from "bun:test";
import { MemoryClient } from "../../../src/memory/client.ts";

test("older Memory backends can omit a logical path, but cannot supply a different topic path", async () => {
  const entries = [
    {
      slot: "writing-format",
      value: "prose",
      updated_utc: "2026-12-15",
      revision: "1".repeat(32),
      source: "pi-operator",
      provenance: "stated",
    },
  ];
  const legacy = {
    topic: "writing",
    name: "Writing",
    description: "Writing format and examples",
    aliases: ["prose", "redaccion"],
    updated_utc: "2026-12-15",
    size: Buffer.byteLength(JSON.stringify(entries)),
    sources: ["pi-operator"],
    revision: "2".repeat(32),
  };
  const client = new MemoryClient("/unused");
  client.request = async () => ({ base: [], index: [legacy] });
  assert.equal((await client.snapshot()).index[0]?.path, "memory/writing");
  client.request = async () => ({ entries, document: legacy });
  assert.equal(
    (await client.topic("writing")).document?.path,
    "memory/writing",
  );
  client.request = async () => ({
    base: [],
    index: [{ ...legacy, path: "memory/workflow" }],
  });
  await assert.rejects(() => client.snapshot(), /Invalid Memory index/u);
  client.request = async () => ({
    entries,
    document: { ...legacy, path: "memory/workflow" },
  });
  await assert.rejects(
    () => client.topic("writing"),
    /Invalid Memory document/u,
  );
});

test("Memory reviews a batch in one call and rejects unrelated or repeated slots", async () => {
  const client = new MemoryClient("/unused");
  const entry = {
    slot: "detail",
    value: "brief",
    updated_utc: "2026-12-15",
    revision: "1".repeat(32),
    source: "pi-operator",
    provenance: "stated",
  };
  let calls = 0;
  client.request = async (request) => {
    calls++;
    assert.deepEqual(request, {
      action: "inspect_many",
      slots: ["detail", "language"],
    });
    return { entries: [entry] };
  };
  const current = await client.inspectMany(["detail", "language"]);
  assert.equal(calls, 1);
  assert.equal(current.get("detail")?.revision, entry.revision);
  assert.equal(current.has("language"), false);
  await assert.rejects(() => client.inspectMany(["detail", "detail"]));
  client.request = async () => ({ entries: [entry, entry] });
  await assert.rejects(() => client.inspectMany(["language", "detail"]));
  client.request = async () => ({ entries: [entry] });
  await assert.rejects(() => client.inspectMany(["language", "test-scope"]));
});
