import assert from "node:assert/strict";
import { writeOldSecondaryFixture } from "../../../fixtures/legacy-secondary.ts";
import { test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listChildSessions,
  openChildHistory,
} from "../../../../src/sessions/children/inspect.ts";
import {
  admitChildTurn,
  completeChildTurn,
  readChildJournal,
} from "../../../../src/sessions/children/journal.ts";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
} from "../../../../src/sessions/children/rounds.ts";

const pin = {
  provider: "fixture-provider",
  model: "fixture-model",
  thinking: "low" as const,
};
const seal = "a".repeat(64);
const noop = () => {};

async function fixture(home: string) {
  const cwd = join(home, "project");
  const parent = SessionManager.create(cwd, join(home, "parents"));
  parent.appendMessage({
    role: "user",
    content: "PARENT-PRIVATE-TEXT",
    timestamp: Date.now(),
  });
  const origin = parent.appendMessage({
    role: "user",
    content: "Origin",
    timestamp: Date.now(),
  });
  const ctx = { cwd, sessionManager: parent };
  const pi = {
    appendEntry: (type: string, data?: unknown) => {
      parent.appendCustomEntry(type, data);
    },
  };
  async function prepare(title: string) {
    const child = await prepareSecondaryRound(
      ctx,
      home,
      seal,
      undefined,
      title,
      { initial: pin, bind: () => seal },
    );
    await claimSecondaryRound(ctx, home, child, noop);
    protectChildParent(pi, ctx, child, noop);
    const parentSession = parent.getSessionFile();
    assert.ok(parentSession);
    return {
      child,
      identity: { id: child.sessionId, parentSession, cwd, ...pin },
    };
  }
  async function finish(title: string) {
    const { child, identity } = await prepare(title);
    const admitted = await admitChildTurn(home, identity, 1, "Child prompt");
    const complete = await completeChildTurn(
      home,
      identity,
      admitted,
      "Child report",
    );
    await saveSecondaryRound(pi, ctx, home, child, seal, noop, complete.digest);
    return {
      child,
      identity,
      completed: join(
        home,
        ".pi",
        "harmony",
        "sessions",
        "children",
        child.sessionId,
        "1.completed.jsonl",
      ),
    };
  }
  return { ctx, parent, pi, prepare, finish, origin };
}

test.skipIf(process.platform !== "linux")(
  "child inspector resolves issued rows on the active parent and shows only their own text",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-inspector-"));
    try {
      const { ctx, parent, pi, finish, prepare, origin } = await fixture(home);
      const { child, completed } = await finish("Verified child");
      const orphan = await prepare("Interrupted child");
      await admitChildTurn(home, orphan.identity, 1, "Interrupted prompt");
      await writeOldSecondaryFixture(home, pi);
      const result = await listChildSessions(ctx, home);
      assert.equal(result.length, 1);
      const [row] = result;
      assert.ok(row);
      assert.deepEqual(
        { id: row.id, title: row.title, model: row.model, round: row.round },
        {
          id: child.sessionId,
          title: "Verified child",
          model: pin.model,
          round: 1,
        },
      );
      assert.deepEqual(await openChildHistory(ctx, home, row), [
        { role: "user", content: "Child prompt" },
        { role: "assistant", content: "Child report" },
      ]);
      await assert.rejects(
        openChildHistory(ctx, home, { ...row }),
        /Choose a secondary/,
      );
      await assert.rejects(
        openChildHistory({ ...ctx, cwd: home }, home, row),
        /saved primary|changed/,
      );
      const original = await readFile(completed, "utf8");
      await writeFile(
        completed,
        original.replace("Child report", "Changed body"),
      );
      await assert.rejects(
        openChildHistory(ctx, home, row),
        /no longer matches its parent/,
      );
      await writeFile(completed, original);
      parent.appendMessage({
        role: "user",
        content: "A newer primary head",
        timestamp: Date.now(),
      });
      await assert.rejects(
        openChildHistory(ctx, home, row),
        /The primary session changed/,
      );
      const [secondSelection] = await listChildSessions(ctx, home);
      assert.ok(secondSelection);
      const originalHead = parent.getLeafId();
      assert.ok(originalHead);
      parent.branch(origin);
      parent.appendMessage({
        role: "user",
        content: "Sibling after origin",
        timestamp: Date.now(),
      });
      parent.branch(originalHead);
      await assert.rejects(
        openChildHistory(ctx, home, secondSelection),
        /The primary session changed/,
      );
      assert.deepEqual(await listChildSessions(ctx, home), []);
      const first = parent.getBranch()[0];
      assert.ok(first);
      parent.branch(first.id);
      parent.appendMessage({
        role: "user",
        content: "Foreign branch",
        timestamp: Date.now(),
      });
      await assert.rejects(
        openChildHistory(ctx, home, secondSelection),
        /The primary session changed/,
      );
      assert.deepEqual(await listChildSessions(ctx, home), []);
      assert.ok(origin);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "child inspector rejects changed proofs and shows only completed history after an interrupted follow-up",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-proof-"));
    try {
      const { ctx, finish } = await fixture(home);
      const { child, completed, identity } = await finish("One complete round");
      const [row] = await listChildSessions(ctx, home);
      assert.ok(row);
      const record = join(
        home,
        ".pi",
        "harmony",
        "sessions",
        "secondary",
        child.sessionId + ".1.json",
      );
      const original = await readFile(record, "utf8");
      await writeFile(
        record,
        original.replace("One complete round", "Changed title"),
      );
      assert.deepEqual(await listChildSessions(ctx, home), []);
      await assert.rejects(
        openChildHistory(ctx, home, row),
        /The secondary changed/,
      );
      await writeFile(record, original);
      const first = await readFile(completed, "utf8");
      await rm(completed);
      assert.deepEqual(await listChildSessions(ctx, home), []);
      await writeFile(completed, first, { mode: 0o600 });
      const previous = await readChildJournal(home, identity, 1, "completed");
      const followUp = await prepareSecondaryRound(
        ctx,
        home,
        seal,
        child.sessionId,
        undefined,
        { bind: () => seal },
      );
      await claimSecondaryRound(ctx, home, followUp, noop);
      await admitChildTurn(
        home,
        identity,
        2,
        "UNACKNOWLEDGED PENDING PROMPT",
        previous,
      );
      const [stillCompleted] = await listChildSessions(ctx, home);
      assert.equal(stillCompleted?.id, row.id);
      assert.equal(stillCompleted?.round, 1);
      assert.deepEqual(
        await openChildHistory(ctx, home, row),
        previous.messages,
      );
      await assert.rejects(
        prepareSecondaryRound(ctx, home, seal, child.sessionId, undefined, {
          bind: () => seal,
        }),
        /already admitted/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "child selector bounds the newest branch candidates without opening arbitrary history",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-window-"));
    try {
      const { ctx, parent, finish } = await fixture(home);
      await finish("Old outside the window");
      for (let i = 0; i < 64; i++) {
        const id = randomUUID();
        parent.appendCustomEntry("harmony-secondary-session", {
          kind: "child-admitted",
          session_id: id,
        });
        parent.appendCustomEntry("harmony-secondary-session", {
          session_id: id,
          round: 1,
          digest: seal,
        });
      }
      // Broken newer records are hidden and do not extend the metadata window.
      assert.deepEqual(await listChildSessions(ctx, home), []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
