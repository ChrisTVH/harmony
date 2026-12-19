import assert from "node:assert/strict";
import { test } from "bun:test";
import { MemoryDisclosure } from "../../../src/memory/disclosure.ts";

test("Memory disclosure authorization belongs to one request and one grant", () => {
  const gate = new MemoryDisclosure<object>();
  const owner = {};
  const firstGrant = {};
  const nextGrant = {};
  assert.ok(gate.current(owner, undefined));
  gate.issue(owner, firstGrant);
  assert.ok(gate.pending(owner));
  assert.ok(gate.current(owner, firstGrant));
  assert.ok(!gate.current(owner, undefined));
  assert.ok(!gate.current(owner, nextGrant));
  gate.begin(owner);
  assert.ok(gate.current(owner, nextGrant));
});

test("Memory context remains ineligible for warming after its request ends", () => {
  const gate = new MemoryDisclosure<object>();
  const owner = {};
  const other = {};
  assert.ok(!gate.blockReplay(owner));
  gate.issue(owner, {});
  gate.begin(owner);
  assert.ok(!gate.pending(owner));
  assert.ok(gate.blockReplay(owner));
  assert.ok(!gate.blockReplay(other));
});
