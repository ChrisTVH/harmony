import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import {
  admitChildTurn,
  completeChildTurn,
} from "../../../src/sessions/children/journal.ts";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
} from "../../../src/sessions/children/rounds.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import {
  parseSessionRpcEvent,
  type SessionRpcEvent,
} from "../../fixtures/rpc.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const current = () => true;

for (const declineStartup of [false, true])
  test.skipIf(!piCli || process.platform !== "linux")(
    declineStartup
      ? "Pi preserves the family scan position when the startup review is declined"
      : "Pi startup archives a settled family, then the operator can restore and purge it",
    async () => {
      const temp = await mkdtemp(join(tmpdir(), "harmony-pi-family-"));
      const home = join(temp, "home"),
        cwd = join(temp, "project");
      const bin = join(home, ".bun", "bin"),
        agent = join(home, ".pi", "agent");
      const root = join(home, ".pi", "harmony", "sessions");
      try {
        await Promise.all([
          mkdir(bin, { recursive: true }),
          mkdir(agent, { recursive: true }),
          mkdir(cwd),
          mkdir(root, { recursive: true, mode: 0o700 }),
        ]);
        await Promise.all([
          symlink(process.execPath, join(bin, "bun")),
          symlink(piCli!, join(bin, "pi")),
          writeFile(
            join(agent, "settings.json"),
            JSON.stringify({ packages: [pkg] }),
          ),
          writeFile(
            join(root, "..", "preferences.toml"),
            "version = 1\n[session_retention]\narchive_after_days = 1\nconfirm_auto_cleanup = true\n",
            { mode: 0o600 },
          ),
        ]);

        const parent = SessionManager.create(cwd, root);
        parent.appendMessage({
          role: "user",
          content: "Synthetic parent fixture",
          timestamp: Date.now(),
        });
        const ctx = { sessionManager: parent };
        const pi = {
          appendEntry: (type: string, data?: unknown): void => {
            parent.appendCustomEntry(type, data);
          },
        };
        const pin = {
          provider: "fixture",
          model: "reader",
          thinking: "off" as const,
        };
        const binding = "a".repeat(64);
        const round = await prepareSecondaryRound(
          ctx,
          home,
          binding,
          undefined,
          "Fixture child",
          { initial: pin, bind: () => binding },
        );
        await claimSecondaryRound(ctx, home, round, current);
        protectChildParent(pi, ctx, round, current);
        const parentPath = parent.getSessionFile();
        assert.ok(parentPath);
        const identity = {
          id: round.sessionId,
          parentSession: parentPath,
          cwd,
          ...pin,
        };
        const admitted = await admitChildTurn(
          home,
          identity,
          1,
          "Synthetic prompt",
        );
        const done = await completeChildTurn(
          home,
          identity,
          admitted,
          "Synthetic reply",
        );
        await saveSecondaryRound(
          pi,
          ctx,
          home,
          round,
          binding,
          current,
          done.digest,
        );
        const childPath = join(
          root,
          "children",
          round.sessionId,
          "1.completed.jsonl",
        );
        const parentBefore = await readFile(parentPath);
        const childBefore = await readFile(childPath);
        const archived = join(
          root,
          "archived-families",
          parent.getSessionId() + ".family.gz",
        );
        const old = new Date(Date.now() - 3 * 86_400_000);
        await Promise.all(
          [
            parentPath,
            childPath,
            join(root, "children", round.sessionId, "1.admitted.jsonl"),
            join(root, "secondary", round.sessionId + ".1.json"),
            join(root, "secondary", round.sessionId + ".1.claim"),
          ].map((file) => utimes(file, old, old)),
        );

        // Force the bounded scan to offer a continuation. These foreign families
        // are never eligible, but would otherwise move past the reviewed family.
        for (let i = 0; i < 8; i++) {
          const id = "foreign-" + i;
          const path = join(root, "9999-12-31T00-00-00-000Z_" + id + ".jsonl");
          const header = {
            type: "session",
            version: 3,
            id,
            cwd: join(temp, "foreign"),
          };
          const marker = {
            type: "custom",
            customType: "harmony-secondary-session",
          };
          await writeFile(
            path,
            JSON.stringify(header) + "\n" + JSON.stringify(marker) + "\n",
            { mode: 0o600 },
          );
          await utimes(path, old, old);
        }
        const abandoned = randomUUID();
        const abandonedPath = join(root, "children", abandoned);
        if (declineStartup) {
          await admitChildTurn(
            home,
            {
              id: abandoned,
              cwd,
              parentSession: join(
                root,
                "2026-12-01T00-00-00-000Z_" + randomUUID() + ".jsonl",
              ),
              ...pin,
            },
            1,
            "Synthetic interrupted prompt",
          );
          const stale = new Date(Date.now() - 8 * 86_400_000);
          await utimes(join(abandonedPath, "1.admitted.jsonl"), stale, stale);
          await utimes(abandonedPath, stale, stale);
        }
        const active = SessionManager.create(cwd, root);
        active.appendMessage({
          role: "user",
          content: "Separate active operator session",
          timestamp: Date.now(),
        });
        const activePath = active.getSessionFile();
        assert.ok(activePath);
        const child = spawn(
          "/bin/sh",
          [
            launcher,
            "--session",
            activePath,
            "--mode",
            "rpc",
            "--no-mcp",
            "--no-skills",
          ],
          {
            cwd,
            env: {
              HOME: home,
              PATH: process.env.PATH,
              PI_OFFLINE: "1",
              TERM: "dumb",
              HARMONY_BIN: harmonyBin,
              HARMONY_READ_ROOT: cwd,
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        const closed = once(child, "close");
        let diagnostics = "";
        child.stderr.setEncoding("utf8").on("data", (data) => {
          diagnostics += data;
        });
        const lines = createInterface({ input: child.stdout });
        const events = lines[Symbol.asyncIterator]();
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 30_000);
        const send = (object: object) =>
          child.stdin.write(JSON.stringify(object) + "\n");
        const until = async (
          testEvent: (event: SessionRpcEvent) => boolean,
        ) => {
          for (;;) {
            const next = await events.next();
            if (next.done)
              throw new Error(
                "Pi closed before the family event: " + diagnostics,
              );
            const event = parseSessionRpcEvent(next.value);
            if (!event) continue;
            if (event.method === "notify" && event.notifyType === "warning")
              diagnostics += event.message + "\n";
            if (testEvent(event)) return event;
          }
        };
        async function command(action: string, receipt: string): Promise<void> {
          send({
            type: "prompt",
            id: action,
            message:
              "/harmony sessions " + action + " " + parent.getSessionId(),
          });
          const approval = await until((event) => event.method === "confirm");
          assert.match(approval.message!, /Child sessions: 1/u);
          assert.ok(approval.message!.includes(parent.getSessionId()));
          send({
            type: "extension_ui_response",
            id: approval.id,
            confirmed: true,
          });
          await until(
            (event) => event.method === "notify" && event.message === receipt,
          );
        }
        try {
          const startup = await until(
            (event) =>
              event.method === "confirm" &&
              event.title === "Clean up Harmony sessions?",
          );
          assert.ok(startup.message!.includes(parent.getSessionId()));
          assert.match(
            startup.message!,
            /No family will be permanently deleted/u,
          );
          assert.deepEqual(await readFile(parentPath), parentBefore);
          assert.match(startup.message!, /This pass is limited/u);
          if (declineStartup) {
            send({
              type: "extension_ui_response",
              id: startup.id,
              confirmed: false,
            });
            send({ type: "get_state", id: "after-decline" });
            await until(
              (event) =>
                event.type === "response" && event.id === "after-decline",
            );
            await assert.rejects(stat(join(root, ".retention-scan")), {
              code: "ENOENT",
            });
            send({
              type: "prompt",
              id: "cleanup",
              message: "/harmony sessions cleanup",
            });
            const manual = await until(
              (event) =>
                event.method === "confirm" &&
                event.title === "Clean up Harmony sessions?",
            );
            assert.ok(manual.message!.includes(parent.getSessionId()));
            send({
              type: "extension_ui_response",
              id: manual.id,
              confirmed: true,
            });
          } else
            send({
              type: "extension_ui_response",
              id: startup.id,
              confirmed: true,
            });
          await until(
            (event) =>
              event.method === "notify" &&
              (event.message?.includes("archived one verified family") ??
                false),
          );
          const archiveBefore = await readFile(archived);
          await assert.rejects(stat(parentPath), { code: "ENOENT" });
          await assert.rejects(stat(childPath), { code: "ENOENT" });
          await command(
            "restore-family",
            "Session family restored. No session was activated.",
          );
          assert.deepEqual(await readFile(parentPath), parentBefore);
          assert.deepEqual(await readFile(childPath), childBefore);

          const publishedInode = (await stat(parentPath)).ino;
          await writeFile(archived, archiveBefore, { mode: 0o600 });
          send({
            type: "prompt",
            id: "blocked-purge",
            message: "/harmony sessions purge-family " + parent.getSessionId(),
          });
          await until(
            (event) =>
              event.method === "notify" &&
              (event.message?.includes("No eligible verified session family") ??
                false),
          );
          await command(
            "restore-family",
            "Session family restored. No session was activated.",
          );
          await assert.rejects(stat(archived), { code: "ENOENT" });
          assert.equal((await stat(parentPath)).ino, publishedInode);

          send({ type: "get_state", id: "after" });
          const after = await until(
            (event) => event.type === "response" && event.id === "after",
          );
          assert.equal(after.data?.sessionFile, activePath);
          if (declineStartup) {
            const before = await readFile(
              join(abandonedPath, "1.admitted.jsonl"),
            );
            send({
              type: "prompt",
              id: "orphan",
              message: "/harmony sessions quarantine-orphan " + abandoned,
            });
            const review = await until(
              (event) =>
                event.method === "confirm" &&
                event.title === "Quarantine this child journal?",
            );
            assert.match(
              review.message!,
              /No files will be permanently deleted/u,
            );
            assert.ok(review.message!.includes(abandoned));
            assert.ok(
              !review.message!.includes("Synthetic interrupted prompt"),
            );
            send({
              type: "extension_ui_response",
              id: review.id,
              confirmed: true,
            });
            await until(
              (event) =>
                event.method === "notify" &&
                (event.message?.includes("Child journal quarantined") ?? false),
            );
            await assert.rejects(stat(abandonedPath), { code: "ENOENT" });
            assert.deepEqual(
              await readFile(
                join(
                  root,
                  "quarantined-children",
                  abandoned,
                  "1.admitted.jsonl",
                ),
              ),
              before,
            );
          }
          await command("archive-family", "Session family archived.");
          await command(
            "purge-family",
            "Archived session family permanently deleted.",
          );
          await assert.rejects(stat(archived), { code: "ENOENT" });
          await assert.rejects(stat(parentPath), { code: "ENOENT" });
          await assert.rejects(stat(childPath), { code: "ENOENT" });
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          child.kill("SIGTERM");
          await closed;
        }
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    },
    45_000,
  );
