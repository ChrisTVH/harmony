import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin } from "../../fixtures/paths.ts";
import { PilotStore, type CheckStatus } from "./pilot-store.ts";

const hour = 3_600_000;
const base = Date.UTC(2026, 11, 14, 12);
const receipt = Type.Object({
  id: Type.Literal("pilot"),
  status: Type.Literal("ok"),
  result: Type.Object(
    { status: Type.Union([Type.Literal("valid"), Type.Literal("invalid")]) },
    { additionalProperties: false },
  ),
});

function jsonCheck(cwd: string, text: string): CheckStatus {
  const child = spawnSync(harmonyBin, [], {
    cwd,
    env: {},
    timeout: 3000,
    maxBuffer: 4096,
    encoding: "utf8",
    input:
      JSON.stringify({
        id: "pilot",
        version: 1,
        operation: "checks.json_syntax",
        params: { text },
      }) + "\n",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stdout, /fixture-content/u);
  return checked(receipt, JSON.parse(child.stdout)).result.status;
}

async function withPilot(
  run: (db: PilotStore, path: string, cwd: string) => void,
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-automation-evaluation-"));
  const path = join(cwd, "pilot.sqlite");
  const db = new PilotStore(path);
  try {
    run(db, path, cwd);
  } finally {
    db.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("offline pilot deduplicates competing claims, persists one operator row and stops at its run limit", async () => {
  await withPilot((db, path, cwd) => {
    db.configure(base + 8 * hour, 3, "America/Santo_Domingo");
    assert.equal(db.claim(base, base), undefined);
    db.approve();
    const secondConnection = new PilotStore(path);
    try {
      const first = db.claim(base, base);
      assert.ok(first && db.canDispatch(first, base));
      assert.equal(secondConnection.claim(base, base), undefined);
      assert.equal(
        db.complete(first, base + 1, jsonCheck(cwd, '{"fixture-content":')),
        true,
      );
      assert.equal(secondConnection.complete(first, base + 2, "valid"), false);
    } finally {
      secondConnection.close();
    }
    // No UI read happened before the commit. A reopened view sees the same row.
    const reopened = new PilotStore(path);
    try {
      for (const offset of [1, 2]) {
        const due = base + offset * hour;
        const next = reopened.claim(due, due);
        assert.ok(next);
        const raw =
          offset === 1 ? '{"fixture-content":' : '{"fixture-content":true}';
        assert.equal(
          reopened.complete(next, due + 1, jsonCheck(cwd, raw)),
          true,
        );
      }
      const expected = [{ due: base, status: "invalid" }];
      assert.deepEqual(reopened.operatorRows(base + 3 * hour), expected);
      assert.deepEqual(reopened.operatorRows(base + 3 * hour), expected);
      assert.equal(reopened.claim(base + 3 * hour, base + 3 * hour), undefined);
    } finally {
      reopened.close();
    }
  });
});

test("offline pilot rejects revoked, cancelled, old-time-zone and expired leases", async () => {
  await withPilot((db) => {
    db.configure(base + 6 * hour, 10, "UTC");
    db.approve();
    const revoked = db.claim(base, base);
    assert.ok(revoked);
    db.revoke();
    assert.equal(db.canDispatch(revoked, base + 1), false);
    assert.equal(db.complete(revoked, base + 2, "invalid"), false);
    db.approve();
    const cancelled = db.claim(base + hour, base + hour);
    assert.ok(cancelled && db.canDispatch(cancelled, base + hour));
    db.cancel();
    assert.equal(db.complete(cancelled, base + hour + 2, "invalid"), false);
    assert.deepEqual(db.operatorRows(base + hour + 2), []);
    db.approve();
    const oldZone = db.claim(base + 2 * hour, base + 2 * hour);
    assert.ok(oldZone);
    db.configure(base + 5 * hour, 10, "Asia/Tokyo");
    assert.equal(db.complete(oldZone, base + 2 * hour + 1, "invalid"), false);
    assert.equal(db.claim(base + 3 * hour, base + 3 * hour), undefined);
    db.approve();
    const stale = db.claim(base + 3 * hour, base + 3 * hour);
    assert.ok(stale);
    assert.equal(db.complete(stale, stale.deadline, "invalid"), false);
    assert.equal(db.claim(base + 4 * hour, base + 3 * hour), undefined);
    assert.equal(db.claim(base + 5 * hour, base + 5 * hour), undefined);
  });
});

test("offline pilot does not dispatch offline or retry an outcome lost at restart", async () => {
  await withPilot((db, path) => {
    db.configure(base + 6 * hour, 5, "UTC");
    db.approve();
    assert.equal(db.claim(base, base, false), undefined);
    assert.equal(db.claim(base + 60_000, base), undefined);
    const next = db.claim(base + hour, base + hour);
    assert.ok(next && db.canDispatch(next, base + hour));
    const reopened = new PilotStore(path);
    try {
      assert.equal(reopened.claim(base + hour + 1, base + hour), undefined);
      assert.deepEqual(reopened.operatorRows(base + 2 * hour), []);
    } finally {
      reopened.close();
    }
  });
});

test("offline pilot withholds a committed result if reporting is revoked before the view opens", async () => {
  await withPilot((db, path) => {
    db.configure(base + 4 * hour, 4, "UTC");
    db.approve();
    const lease = db.claim(base, base);
    assert.ok(lease);
    assert.equal(db.complete(lease, base + 1, "invalid"), true);
    const operatorView = new PilotStore(path);
    try {
      db.revoke();
      assert.deepEqual(operatorView.operatorRows(base + 2), []);
      db.approve();
      assert.deepEqual(operatorView.operatorRows(base + 3), []);
      assert.equal(operatorView.complete(lease, base + 4, "valid"), false);
    } finally {
      operatorView.close();
    }
  });
});
