import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { verifyJournalAsync } from "../../../src/agents/primary/session-journal.ts";
import { publishReplCheckpoint } from "../../../src/codemode/checkpoints/checkpoint.ts";
import {
  applyReplWrites,
  openReplCell,
} from "../../../src/codemode/repl/repl.ts";
import { executeScript } from "../../../src/codemode/runtime.ts";
import { boundedScript } from "../../../src/codemode/source.ts";

test("Code Mode data cells reject unbounded and non-JSON state", () => {
  assert.deepEqual(
    applyReplWrites(
      { one: 1, two: 2 },
      { set: { three: [3] }, delete: ["one"] },
    ),
    { two: 2, three: [3] },
  );
  assert.throws(
    () =>
      applyReplWrites(
        {},
        { set: { oversized: "a".repeat(16_385) }, delete: [] },
      ),
    /budget/u,
  );
  assert.throws(
    () =>
      applyReplWrites({}, { set: { bad: new Uint8Array([1]) }, delete: [] }),
    /budget/u,
  );
  assert.throws(
    () => applyReplWrites({}, { set: {}, delete: ["__proto__"] }),
    /key/u,
  );
  assert.throws(
    () =>
      boundedScript({
        code: '// @options: {"repl":true,"background":true}\nreturn 1;',
      }),
    /foreground/u,
  );
});

test.skipIf(process.platform !== "linux")(
  "real QuickJS data cells persist only successful JSON state within the saved branch and model",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harmony-codemode-repl-"));
    try {
      const directory = join(cwd, "sessions");
      await mkdir(directory, { mode: 0o700 });
      const manager = SessionManager.create(cwd, directory);
      const root = manager.appendMessage({
        role: "user",
        content: "Fixture",
        timestamp: 0,
      });
      const model = {
        provider: "fixture",
        id: "model",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      function view(sessionManager: SessionManager, modelId = model.id) {
        return { cwd, model: { ...model, id: modelId }, sessionManager };
      }
      function cell(
        session: SessionManager,
        modelId?: string,
        rules = "original",
      ) {
        return openReplCell(
          {
            appendEntry(type: string, data?: unknown) {
              session.appendCustomEntry(type, data);
            },
          },
          view(session, modelId),
          rules,
          () => {},
        );
      }
      async function execute(session: SessionManager, code: string) {
        return executeScript({
          source: boundedScript({
            code: '// @options: {"repl":true}\n' + code,
          }),
          tools: [],
          signal: new AbortController().signal,
          repl: await cell(session),
          async call() {
            throw new Error("The pure cell must never call a tool.");
          },
        });
      }
      await chmod(directory, 0o755);
      await assert.rejects(() => cell(manager), /private session directory/u);
      assert.equal(manager.getLeafId(), root);
      await chmod(directory, 0o700);
      await chmod(cwd, 0o777);
      await assert.rejects(() => cell(manager), /untrusted parent directory/u);
      await chmod(cwd, 0o700);
      const saved = await execute(manager, 'store("count", 5);');
      assert.notEqual(saved.isError, true);
      const failed = await execute(
        manager,
        'store("count", 99); throw new Error("fixture");',
      );
      assert.equal(failed.isError, true);
      const file = manager.getSessionFile();
      assert.ok(file);
      const reopened = SessionManager.open(file);
      const result = await execute(
        reopened,
        'return { count: load("count"), tools: ALL_TOOLS.length };',
      );
      assert.match(JSON.stringify(result.content), /count.*5.*tools.*0/u);
      assert.deepEqual((await cell(reopened, "different")).values, {});
      assert.deepEqual(
        (await cell(reopened, undefined, "different rules")).values,
        {},
      );
      reopened.branch(root);
      reopened.appendCustomEntry("fixture-sibling");
      assert.deepEqual((await cell(reopened)).values, {});
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "REPL preflights the journal and separates post-append failures from rejection",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harmony-checkpoint-"));
    try {
      const session = SessionManager.create(cwd, cwd);
      const leaf = session.appendMessage({
        role: "user",
        content: "Fixture",
        timestamp: 0,
      });
      await assert.rejects(
        () =>
          verifyJournalAsync(session, false, { appendBytes: 32 * 1024 * 1024 }),
        /would exceed/u,
      );
      assert.equal(session.getLeafId(), leaf);
      const file = session.getSessionFile();
      assert.ok(file);
      const pi = {
        appendEntry(type: string, data?: unknown) {
          session.appendCustomEntry(type, data);
        },
      };
      let fenced = false;
      await assert.rejects(
        () =>
          publishReplCheckpoint(
            pi,
            session,
            "fixture",
            {},
            () => {
              fenced = true;
              throw new Error("Cancelled before append");
            },
            () => {},
          ),
        /before append/u,
      );
      assert.ok(fenced);
      assert.equal(SessionManager.open(file).getLeafId(), leaf);
      const cancelled = await publishReplCheckpoint(
        pi,
        session,
        "fixture",
        {},
        () => {},
        () => {
          throw new Error("Cancelled after append");
        },
        true,
      );
      assert.equal(cancelled, "withheld");
      assert.equal(SessionManager.open(file).getLeafId(), session.getLeafId());
      const unconfirmed = await publishReplCheckpoint(
        {
          appendEntry(type, data) {
            pi.appendEntry(type, data);
            appendFileSync(file, "\n");
          },
        },
        session,
        "fixture",
        {},
        () => {},
        () => {},
      );
      assert.equal(unconfirmed, "unconfirmed");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
