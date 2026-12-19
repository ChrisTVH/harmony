import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  decodeFamilyBundle,
  encodeFamilyBundle,
  type FamilyBundle,
} from "../../../src/sessions/families/bundle.ts";

const id = "11111111-1111-4111-8111-000000000001";
const child = "11111111-1111-4111-8111-000000000002";
const parentName = `2026-12-10T12-00-00-000Z_${id}.jsonl`;
const parentKey = "parent/" + parentName;
const bundle: FamilyBundle = {
  id,
  cwd: "/fixture/harmony",
  parentName,
  members: [
    { key: parentKey, bytes: Buffer.from("parent journal\n") },
    { key: `secondary/${child}.32.claim`, bytes: Buffer.alloc(0) },
    {
      key: `children/${child}/1.completed.jsonl`,
      bytes: Buffer.from([0, 255, 9, 10]),
    },
    { key: `secondary/${child}.1.json`, bytes: Buffer.from("child marker\n") },
    {
      key: `children/${child}/32.admitted.jsonl`,
      bytes: Buffer.from("prompt only\n"),
    },
  ],
};

const wireMember = (key: string, bytes: Buffer) => ({
  key,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  base64: bytes.toString("base64"),
});
const parent = wireMember(parentKey, Buffer.from("P"));
const envelope = () => ({
  version: 1,
  id,
  cwd: bundle.cwd,
  parentName,
  members: [parent],
});
const pack = (value: unknown) => gzipSync(JSON.stringify(value));

test("family bundle preserves raw bytes and emits the same canonical envelope for any member order", async () => {
  const zipped = await encodeFamilyBundle(bundle);
  const reversed = await encodeFamilyBundle({
    ...bundle,
    members: [...bundle.members].reverse(),
  });
  assert.deepEqual(gunzipSync(reversed), gunzipSync(zipped));
  const decoded = await decodeFamilyBundle(zipped);
  assert.deepEqual(decoded, {
    ...bundle,
    members: [...bundle.members].sort((a, b) => (a.key < b.key ? -1 : 1)),
  });
});

test("family bundle rejects unsafe member keys, wrong parents and duplicate members on both sides", async () => {
  const invalidKeys = [
    `children/${child}/0.admitted.jsonl`,
    `children/${child}/33.completed.jsonl`,
    `children/${child}/01.completed.jsonl`,
    `secondary/${child}.1.json\n`,
    `secondary/${child.toUpperCase().replace("b", "B")}.1.txt`,
    `children/${child}/../1.completed.jsonl`,
    "parent/../../unrelated.jsonl",
    "/other",
  ];
  for (const key of invalidKeys) {
    const bytes = Buffer.from("x");
    await assert.rejects(
      encodeFamilyBundle({
        ...bundle,
        members: [...bundle.members, { key, bytes }],
      }),
    );
    const members = [parent, wireMember(key, bytes)].sort((a, b) =>
      a.key < b.key ? -1 : 1,
    );
    await assert.rejects(decodeFamilyBundle(pack({ ...envelope(), members })));
  }
  await assert.rejects(encodeFamilyBundle({ ...bundle, id: child }));
  await assert.rejects(
    encodeFamilyBundle({
      ...bundle,
      members: [bundle.members[0]!, bundle.members[0]!],
    }),
  );
  await assert.rejects(
    decodeFamilyBundle(pack({ ...envelope(), members: [parent, parent] })),
  );
  await assert.rejects(
    decodeFamilyBundle(
      pack({
        ...envelope(),
        members: [wireMember(`secondary/${child}.1.json`, Buffer.alloc(0))],
      }),
    ),
  );
  await assert.rejects(decodeFamilyBundle(pack({ ...envelope(), id: child })));
});

test("family bundle rejects noncanonical or corrupted envelopes", async () => {
  const correct = JSON.stringify(envelope());
  for (const text of [
    correct.replace('"version":1', '"version":1,"version":1'),
    " " + correct,
    "\uFEFF" + correct,
  ])
    await assert.rejects(decodeFamilyBundle(gzipSync(text)));
  for (const modified of [
    { ...envelope(), version: 2 },
    { ...envelope(), extra: true },
    { ...envelope(), cwd: "relative" },
    { ...envelope(), members: [{ ...parent, sha256: "0".repeat(64) }] },
    { ...envelope(), members: [{ ...parent, base64: "UB==" }] }, // Same bytes, nonzero padding bits.
    { ...envelope(), members: [{ ...parent, base64: parent.base64 + "    " }] },
    { ...envelope(), members: [{ ...parent, method: "custom" }] },
  ])
    await assert.rejects(decodeFamilyBundle(pack(modified)));
  const compressed = pack(envelope());
  await assert.rejects(decodeFamilyBundle(compressed.subarray(0, -1)));
  await assert.rejects(decodeFamilyBundle(gzipSync(Buffer.from([0xff]))));
});

test("family bundle bounds entries, aggregate raw member bytes and decompression", async () => {
  const over = 32 * 1024 * 1024 + 1;
  await assert.rejects(
    encodeFamilyBundle({
      ...bundle,
      members: [{ key: parentKey, bytes: Buffer.alloc(over) }],
    }),
  );
  const excessive = Array.from({ length: 2049 }, () => parent);
  await assert.rejects(
    decodeFamilyBundle(pack({ ...envelope(), members: excessive })),
  );
  await assert.rejects(decodeFamilyBundle(Buffer.alloc(46 * 1024 * 1024 + 1)));
  const tooLarge = gzipSync(Buffer.alloc(45 * 1024 * 1024 + 1, 0x20));
  await assert.rejects(decodeFamilyBundle(tooLarge));
});
