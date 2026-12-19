import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import {
  admitChildTurn,
  completeChildTurn,
  readChildJournal,
} from "../../../../src/sessions/children/journal.ts";
import {
  parkInterruptedChild,
  reviewInterruptedChild,
  verifyDifferentChildPrompt,
} from "../../../../src/sessions/children/recovery.ts";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
} from "../../../../src/sessions/children/rounds.ts";

test.skipIf(process.platform !== "linux")(
  "first child interruption keeps its authenticated pin and parks unacknowledged text without replay",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-recover-"));
    try {
      const root = join(home, ".pi", "harmony", "sessions");
      await mkdir(root, { recursive: true });
      await chmod(root, 0o700);
      const cwd = join(home, "project");
      await mkdir(cwd);
      const manager = SessionManager.create(cwd, root);
      manager.appendMessage({
        role: "user",
        content: "Synthetic primary",
        timestamp: Date.now(),
      });
      const ctx = { sessionManager: manager };
      const pi = {
        appendEntry: (type: string, data?: unknown): void => {
          manager.appendCustomEntry(type, data);
        },
      };
      const pin = {
        provider: "fixture",
        model: "reader",
        thinking: "off" as const,
      };
      const binding = "b".repeat(64);
      const initial = await prepareSecondaryRound(
        ctx,
        home,
        binding,
        undefined,
        "Child",
        { initial: pin, bind: () => binding },
      );
      protectChildParent(pi, ctx, initial, () => {});
      await claimSecondaryRound(ctx, home, initial);
      const parentSession = manager.getSessionFile();
      assert.ok(parentSession);
      const child = { id: initial.sessionId, cwd, parentSession, ...pin };
      const uncertain = await admitChildTurn(
        home,
        child,
        1,
        "Interrupted first prompt",
      );
      await completeChildTurn(
        home,
        child,
        uncertain,
        "Result not yet acknowledged",
      );

      const reopened = {
        sessionManager: SessionManager.open(parentSession, root),
      };
      await assert.rejects(
        prepareSecondaryRound(reopened, home, undefined, child.id, undefined, {
          bind: () => binding,
        }),
        /No such completed/u,
      );
      await assert.rejects(
        prepareSecondaryRound(reopened, home, undefined, child.id, undefined, {
          recover: true,
          bind: () => "c".repeat(64),
        }),
        /approved scope/u,
      );
      const resume = await prepareSecondaryRound(
        reopened,
        home,
        undefined,
        child.id,
        undefined,
        { recover: true, bind: () => binding },
      );
      assert.equal(resume.number, 1);
      assert.deepEqual(resume.child?.pin, pin);
      assert.equal(resume.child?.interrupted, true);
      await assert.rejects(
        reviewInterruptedChild(home, child, 1, "  Interrupted first prompt  "),
        /will not be replayed/u,
      );
      const review = await reviewInterruptedChild(
        home,
        child,
        1,
        "New approved prompt",
      );
      await assert.rejects(
        parkInterruptedChild(
          home,
          child,
          1,
          { ...review, proof: "stale" },
          () => {},
        ),
        /reviewed interruption changed/u,
      );
      assert.equal(
        (await readChildJournal(home, child, 1, "completed")).messages.at(-1)
          ?.content,
        "Result not yet acknowledged",
      );
      const backup = join(root, "interrupted-children", child.id + ".1.json");
      await assert.rejects(
        parkInterruptedChild(home, child, 1, review, () => {
          if (existsSync(backup))
            throw new Error("Interrupted after backup publication");
        }),
        /Interrupted after backup publication/u,
      );
      assert.equal((await stat(backup)).mode & 0o777, 0o600);
      const saved = await readFile(backup, "utf8");
      assert.match(saved, /Result not yet acknowledged/u);
      await writeFile(
        backup,
        saved.replace("Result not yet acknowledged", "Damaged backup"),
      );
      await assert.rejects(
        reviewInterruptedChild(home, child, 1, "New approved prompt"),
        /Invalid interrupted child backup/u,
      );
      assert.equal(
        (await readChildJournal(home, child, 1, "completed")).messages.at(-1)
          ?.content,
        "Result not yet acknowledged",
      );
      assert.ok(
        (await stat(join(root, "secondary", child.id + ".1.claim"))).isFile(),
      );
      await writeFile(backup, saved);
      const fresh = await reviewInterruptedChild(
        home,
        child,
        1,
        "New approved prompt",
      );
      await parkInterruptedChild(home, child, 1, fresh, () => {});
      await assert.rejects(
        verifyDifferentChildPrompt(home, child, 1, "Interrupted first prompt"),
        /will not be replayed/u,
      );
      await assert.rejects(readChildJournal(home, child, 1, "admitted"), {
        code: "ENOENT",
      });

      const resumedPi = {
        appendEntry: (type: string, data?: unknown): void => {
          reopened.sessionManager.appendCustomEntry(type, data);
        },
      };
      protectChildParent(resumedPi, reopened, resume, () => {});
      await claimSecondaryRound(reopened, home, resume);
      const attempt = await admitChildTurn(
        home,
        child,
        1,
        "New approved prompt",
      );
      const complete = await completeChildTurn(
        home,
        child,
        attempt,
        "New answer",
      );
      await saveSecondaryRound(
        resumedPi,
        reopened,
        home,
        resume,
        binding,
        () => {},
        complete.digest,
      );
      const acknowledged = await prepareSecondaryRound(
        reopened,
        home,
        undefined,
        child.id,
        undefined,
        { bind: () => binding },
      );
      assert.equal(acknowledged.number, 2);
      assert.equal(acknowledged.child?.previousJournal, complete.digest);
      assert.deepEqual(
        complete.messages.map((message) => message.content),
        ["New approved prompt", "New answer"],
      );
      assert.equal(dirname(child.parentSession), root);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
