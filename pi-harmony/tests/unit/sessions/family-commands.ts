import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createFamilyCommands } from "../../../src/sessions/families/commands.ts";

type Ops = NonNullable<Parameters<typeof createFamilyCommands>[1]>;
const home = "/fixture-operator";
const root = home + "/.pi/harmony/sessions";
const cwd = "/fixture-workspace";
const active = "active-parent";
const target = "target-parent";
const review = {
  id: target,
  parentName: "Fixture\x1b-title",
  cwd,
  children: 2,
  files: 8,
  proof: "approved-proof",
};

function fixture() {
  let leaf = "first";
  let onConfirm = () => true;
  let insideLease = false;
  const calls: string[] = [];
  const notifications: string[] = [];
  const verify =
    (name: string) =>
    async (
      _home: string,
      requestedCwd: string,
      id: string,
      current: Parameters<Ops["reviewFamilyArchive"]>[3],
    ) => {
      assert.ok(insideLease);
      assert.equal(_home, home);
      assert.equal(requestedCwd, cwd);
      assert.equal(id, target);
      assert.deepEqual(current, { id: active, filename: active + ".jsonl" });
      calls.push(name);
      return review;
    };
  const mutate =
    (name: string): Ops["archiveFamily"] =>
    async (_home, proof, current, check) => {
      assert.ok(insideLease && check());
      assert.equal(_home, home);
      assert.equal(proof, review);
      assert.equal(current.id, active);
      calls.push(name);
      return "done";
    };
  const commands = createFamilyCommands(home, {
    reviewFamilyArchive: verify("review-live"),
    reviewStoredFamily: verify("review-archived"),
    archiveFamily: mutate("archive"),
    restoreFamily: mutate("restore"),
    purgeFamily: mutate("purge"),
    async withExclusiveRetention(_home, use) {
      assert.equal(_home, home);
      assert.ok(!insideLease);
      insideLease = true;
      try {
        return await use();
      } finally {
        insideLease = false;
      }
    },
  });
  const ctx = {
    mode: "rpc",
    hasUI: true,
    isIdle: () => true,
    cwd,
    sessionManager: {
      getSessionId: () => active,
      getSessionFile: () => root + "/" + active + ".jsonl",
      getLeafId: () => leaf,
      getCwd: () => cwd,
      getSessionDir: () => root,
    },
    ui: {
      notify: (message: string) => notifications.push(message),
      confirm: async (_title: string, message: string) => {
        assert.ok(!insideLease);
        assert.match(message, /Parent ID: target-parent/);
        assert.match(message, /Child sessions: 2/);
        assert.match(message, /Files: 8/);
        assert.match(message, /Fixture\\u001b-title/);
        calls.push("confirm");
        return onConfirm();
      },
    },
  } as unknown as ExtensionCommandContext;
  return {
    calls,
    notifications,
    setConfirm(fn: () => boolean) {
      onConfirm = fn;
    },
    moveBranch() {
      leaf += ":changed";
    },
    reset: commands.reset,
    run: (action: string, id = target) =>
      commands.routes.find((route) => route.action === action)!.run(ctx, id),
  };
}

test("manual family routes confirm exact review outside the writer gate before taking it again", async () => {
  const mock = fixture();
  await mock.run("archive-family");
  await mock.run("restore-family");
  await mock.run("purge-family");
  assert.deepEqual(mock.calls, [
    "review-live",
    "confirm",
    "archive",
    "review-archived",
    "confirm",
    "restore",
    "review-archived",
    "confirm",
    "purge",
  ]);
  assert.ok(
    mock.notifications.some((text) =>
      text.includes("No session was activated."),
    ),
  );
});

test("manual family routes deny active parents, declined review, and a changed operator branch", async () => {
  const mock = fixture();
  await mock.run("purge-family", active);
  assert.deepEqual(mock.calls, []);
  mock.setConfirm(() => false);
  await mock.run("archive-family");
  mock.setConfirm(() => {
    mock.moveBranch();
    return true;
  });
  await mock.run("restore-family");
  mock.setConfirm(() => {
    mock.reset();
    return true;
  });
  await mock.run("purge-family");
  assert.deepEqual(mock.calls, [
    "review-live",
    "confirm",
    "review-archived",
    "confirm",
    "review-archived",
    "confirm",
  ]);
});
