import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import {
  checkpointJob,
  recoverJobs,
} from "../../../src/codemode/jobs/recovery.ts";

test.skipIf(process.platform !== "linux")(
  "job recovery exposes status only inside the original journal branch and model",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-code-journal-"));
    try {
      const manager = SessionManager.create(home, join(home, "pi"));
      const model = {
        provider: "fixture",
        id: "a",
        api: "openai-completions",
        baseUrl: "https://example.invalid",
      };
      const ctx = { cwd: home, sessionManager: manager, model };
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
      const running = randomUUID(),
        completed = randomUUID(),
        duplicate = randomUUID(),
        orphan = randomUUID();
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: running, state: "running" },
          () => {},
        ),
      );
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: completed, state: "running" },
          () => {},
        ),
      );
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: completed, state: "completed" },
          () => {},
        ),
      );
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: duplicate, state: "running" },
          () => {},
        ),
      );
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: duplicate, state: "running" },
          () => {},
        ),
      );
      assert.ok(
        await checkpointJob(
          pi,
          ctx,
          { id: orphan, state: "completed" },
          () => {},
        ),
      );
      const file = manager.getSessionFile();
      assert.ok(file);
      const reopened = { ...ctx, sessionManager: SessionManager.open(file) };
      assert.deepEqual(await recoverJobs(reopened), {
        kind: "verified",
        jobs: [
          {
            id: completed,
            state: "completed",
            recovered: true,
            result_available: false,
          },
          {
            id: running,
            state: "interrupted",
            recovered: true,
            result_available: false,
          },
        ],
      });
      assert.deepEqual(
        await recoverJobs({ ...reopened, model: { ...model, id: "b" } }),
        { kind: "verified", jobs: [] },
      );
      manager.branch(root);
      manager.appendCustomEntry("different-branch");
      assert.deepEqual(await recoverJobs(ctx), { kind: "verified", jobs: [] });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
