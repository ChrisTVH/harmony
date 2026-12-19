import assert from "node:assert/strict";
import { writeOldSecondaryFixture } from "../../../fixtures/legacy-secondary.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
  secondarySessionBinding,
} from "../../../../src/sessions/children/rounds.ts";

test.skipIf(process.platform !== "linux")(
  "secondary checkpoints reject sibling branches and admit a round only once",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-secondary-branch-"));
    try {
      const manager = SessionManager.create(home, join(home, "pi"));
      const ctx = { sessionManager: manager };
      const pi = {
        appendEntry: (type: string, data?: unknown): void => {
          manager.appendCustomEntry(type, data);
        },
      };
      const root = manager.appendMessage({
        role: "user",
        content: "Fixture",
        timestamp: 0,
      });
      const binding = await secondarySessionBinding(
        ctx,
        home,
        { worker: "fixture" },
        "initial",
      );
      const pin = {
        provider: "fixture",
        model: "fixture",
        thinking: "off" as const,
      };
      const native = { initial: pin, bind: () => binding };
      const first = await prepareSecondaryRound(
        ctx,
        home,
        binding,
        undefined,
        "Saved fixture",
        native,
      );
      protectChildParent(pi, ctx, first, () => {});
      await claimSecondaryRound(ctx, home, first);
      await saveSecondaryRound(
        pi,
        ctx,
        home,
        first,
        "1".repeat(64),
        () => {},
        "2".repeat(64),
      );
      const checkpoint = manager.getLeafId();
      assert.ok(checkpoint);
      const valid = manager.appendCustomEntry("fixture-forward");
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          { bind: () => "0".repeat(64) },
        ),
        /approved scope/u,
      );
      const rotated = await secondarySessionBinding(
        ctx,
        home,
        { worker: "fixture" },
        "rotated",
      );
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          { bind: () => rotated },
        ),
        /approved scope/u,
      );
      const a = await prepareSecondaryRound(
        ctx,
        home,
        undefined,
        first.sessionId,
        undefined,
        native,
      );
      const b = await prepareSecondaryRound(
        ctx,
        home,
        undefined,
        first.sessionId,
        undefined,
        native,
      );
      assert.equal(a.child.previousJournal, "2".repeat(64));
      const results = await Promise.allSettled([
        claimSecondaryRound(ctx, home, a),
        claimSecondaryRound(ctx, home, b),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1,
      );
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          native,
        ),
        /already admitted/u,
      );
      manager.branch(root);
      manager.appendCustomEntry("fixture-sibling");
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          native,
        ),
        /primary branch/u,
      );
      manager.branch(valid);
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          { ...native, recover: true },
        ),
        /branch fork/u,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "secondary storage refuses stale primary journals and does not publish uncommitted reports",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-secondary-storage-"));
    try {
      const manager = SessionManager.create(home, join(home, "pi"));
      const ctx = { sessionManager: manager };
      manager.appendMessage({ role: "user", content: "Fixture", timestamp: 0 });
      const file = manager.getSessionFile();
      assert.ok(file);
      const binding = await secondarySessionBinding(
        ctx,
        home,
        { worker: "fixture" },
        undefined,
      );
      const pin = {
        provider: "fixture",
        model: "fixture",
        thinking: "off" as const,
      };
      const native = { initial: pin, bind: () => binding };
      const round = await prepareSecondaryRound(
        ctx,
        home,
        binding,
        undefined,
        "Saved fixture",
        native,
      );
      const pi = {
        appendEntry: (type: string, data?: unknown): void => {
          manager.appendCustomEntry(type, data);
        },
      };
      protectChildParent(pi, ctx, round, () => {});
      await claimSecondaryRound(ctx, home, round);
      const directory = join(home, ".pi", "harmony", "sessions", "secondary");
      await assert.rejects(
        saveSecondaryRound(
          {
            appendEntry: () => {
              throw new Error("Journal unavailable.");
            },
          },
          ctx,
          home,
          round,
          "1".repeat(64),
          () => {},
          "2".repeat(64),
        ),
        /Journal unavailable/u,
      );
      const names = (await readdir(directory)).sort();
      assert.deepEqual(names, [
        ".binding-key",
        round.sessionId + ".1.claim",
        round.sessionId + ".1.json",
      ]);
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          round.sessionId,
          undefined,
          native,
        ),
        /No such completed/u,
      );
      const other = SessionManager.open(file);
      other.appendCustomEntry("fixture-progress");
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          binding,
          undefined,
          "Other task",
          native,
        ),
        /changed outside/u,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a native child keeps its originating branch across later checkpoints",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-origin-"));
    try {
      const manager = SessionManager.create(home, join(home, "pi"));
      const ctx = { sessionManager: manager };
      const pi = {
        appendEntry: (type: string, data?: unknown): void => {
          manager.appendCustomEntry(type, data);
        },
      };
      const origin = manager.appendMessage({
        role: "user",
        content: "Synthetic parent",
        timestamp: 0,
      });
      const binding = await secondarySessionBinding(
        ctx,
        home,
        { worker: "fixture" },
        undefined,
      );
      const pin = {
        provider: "fixture",
        model: "fixture",
        thinking: "off" as const,
      };
      const native = { initial: pin, bind: () => binding };
      const first = await prepareSecondaryRound(
        ctx,
        home,
        binding,
        undefined,
        "Native child",
        native,
      );
      await claimSecondaryRound(ctx, home, first);
      protectChildParent(pi, ctx, first, () => {});
      await saveSecondaryRound(
        pi,
        ctx,
        home,
        first,
        "1".repeat(64),
        () => {},
        "2".repeat(64),
      );
      const second = await prepareSecondaryRound(
        ctx,
        home,
        undefined,
        first.sessionId,
        undefined,
        native,
      );
      assert.equal(second.branchAnchor, origin);
      await claimSecondaryRound(ctx, home, second);
      await saveSecondaryRound(
        pi,
        ctx,
        home,
        second,
        "1".repeat(64),
        () => {},
        "3".repeat(64),
      );
      const tip = manager.getLeafId();
      assert.ok(tip);
      manager.branch(origin);
      manager.appendCustomEntry("fixture-sibling-after-child-origin");
      manager.branch(tip);
      await assert.rejects(
        prepareSecondaryRound(
          ctx,
          home,
          undefined,
          first.sessionId,
          undefined,
          native,
        ),
        /branch fork/u,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "old secondary IDs cannot resume and their files are not changed",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-old-secondary-"));
    try {
      const manager = SessionManager.create(home, join(home, "pi"));
      const ctx = { sessionManager: manager };
      const pi = {
        appendEntry: (type: string, data?: unknown): void => {
          manager.appendCustomEntry(type, data);
        },
      };
      manager.appendMessage({ role: "user", content: "Parent", timestamp: 0 });
      const old = await writeOldSecondaryFixture(home, pi);
      await assert.rejects(
        prepareSecondaryRound(ctx, home, undefined, old.id, undefined, {
          bind: () => "a".repeat(64),
        }),
        /Old secondary checkpoints cannot be reopened/u,
      );
      assert.equal(await readFile(old.path, "utf8"), old.bytes);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
