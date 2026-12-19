import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  openPatchStatusJournal,
  PATCH_STATUS_ENTRY,
  recoverPatchStatus,
} from "../../../src/codemode/effects/patch/patch-status.ts";

test.skipIf(process.platform !== "linux")(
  "Patch receipts survive reopen without carrying authority or replaying a mutation",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-patch-status-"));
    const sessions = join(dir, "sessions"),
      project = join(dir, "project"),
      other = join(dir, "other");
    const env = {
      HARMONY_CODEMODE_PATCH_STATUS: "1",
      HARMONY_PERMISSION_RULES: '{"profile":"fixture"}',
      HARMONY_READ_ROOT: project,
      HARMONY_APPLY_PATCH_ROOT: project,
      HARMONY_APPLY_PATCH_TRUSTED: "1",
    };
    const before = Object.entries(env).map(
      ([key]) => [key, process.env[key]] as const,
    );
    try {
      await Promise.all([
        mkdir(project),
        mkdir(other),
        mkdir(sessions, { mode: 0o700 }),
      ]);
      Object.assign(process.env, env);
      const manager = SessionManager.create(project, sessions);
      const root = manager.appendMessage({
        role: "user",
        content: "Synthetic fixture",
        timestamp: 0,
      });
      const model = {
        provider: "fixture",
        id: "original",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      const ctx = { cwd: project, sessionManager: manager, model };
      const pi = {
        appendEntry(type: string, data?: unknown) {
          manager.appendCustomEntry(type, data);
        },
      };
      const status = openPatchStatusJournal(pi, ctx);
      const check = (): void => {};
      const file = manager.getSessionFile();
      assert.ok(file);
      const reopen = () => ({
        ...ctx,
        sessionManager: SessionManager.open(file),
      });
      assert.deepEqual(await recoverPatchStatus(reopen(), check), []);
      await status.intent(check, () => {});
      const observed = await recoverPatchStatus(reopen(), check);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]?.status, "unknown");
      assert.deepEqual(await recoverPatchStatus(reopen(), check), observed);
      await status.confirm("applied", check, () => {});
      const confirmed = [{ id: observed[0]?.id, status: "applied" }];
      const saved = await readFile(file, "utf8");
      assert.deepEqual(
        await Promise.all([
          recoverPatchStatus(reopen(), check),
          recoverPatchStatus(reopen(), check),
        ]),
        [confirmed, confirmed],
      );
      assert.equal(await readFile(file, "utf8"), saved);
      const records = manager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType === PATCH_STATUS_ENTRY
            ? [entry.data]
            : [],
        );
      assert.equal(records.length, 2);
      const stored = Type.Object(
        { id: Type.String(), scope: Type.String(), state: Type.String() },
        { additionalProperties: false },
      );
      assert.ok(records.every((entry) => Value.Check(stored, entry)));
      assert.deepEqual(
        await recoverPatchStatus(
          { ...reopen(), model: { ...model, id: "other" } },
          check,
        ),
        [],
      );
      assert.deepEqual(
        await recoverPatchStatus({ ...reopen(), cwd: other }, check),
        [],
      );
      process.env.HARMONY_PERMISSION_RULES = '{"profile":"revoked"}';
      assert.deepEqual(await recoverPatchStatus(reopen(), check), []);
      process.env.HARMONY_PERMISSION_RULES = env.HARMONY_PERMISSION_RULES;
      manager.branch(root);
      manager.appendCustomEntry("sibling");
      assert.deepEqual(await recoverPatchStatus(ctx, check), []);
      const verified = reopen();
      await appendFile(file, "\n");
      await assert.rejects(recoverPatchStatus(verified, check), /journal/u);
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
