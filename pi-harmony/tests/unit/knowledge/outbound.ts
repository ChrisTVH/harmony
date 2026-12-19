import assert from "node:assert/strict";
import { test } from "bun:test";
import { KnowledgeOutbound } from "../../../src/knowledge/outbound.ts";

test("Knowledge disables cache warming after projection and rechecks provider authorization", async () => {
  const outbound = new KnowledgeOutbound<string>();
  const primary = {},
    separate = {};
  assert.equal(outbound.blocksWarming(primary), false);
  outbound.issue(primary, async (model) => {
    assert.equal(model, "authorized");
  });
  assert.equal(await outbound.allowsRequest(primary, "authorized"), true);
  assert.equal(await outbound.allowsRequest(primary, "changed"), false);
  outbound.begin(primary);
  assert.equal(outbound.blocksWarming(primary), true);
  assert.equal(outbound.blocksWarming(separate), false);
  assert.equal(await outbound.allowsRequest(primary, "ordinary"), true);
});

test("Knowledge withholds an in-flight provider check superseded during authorization", async () => {
  const outbound = new KnowledgeOutbound<string>();
  const primary = {};
  const { promise, resolve } = Promise.withResolvers<void>();
  outbound.issue(primary, () => promise);
  const request = outbound.allowsRequest(primary, "old");
  outbound.begin(primary);
  outbound.issue(primary, async () => {});
  resolve();
  assert.equal(await request, false);
  assert.equal(await outbound.allowsRequest(primary, "new"), true);
});
