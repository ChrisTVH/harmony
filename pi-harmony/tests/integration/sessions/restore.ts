import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { test } from "bun:test";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import {
  parseSessionRpcEvent,
  type SessionRpcEvent,
} from "../../fixtures/rpc.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const scopeFixture = fileURLToPath(
  new URL("./restore-scope-pi.ts", import.meta.url),
);
const pkg = fileURLToPath(new URL("../../../", import.meta.url));

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi restores a selected archive after confirmation and can reopen its original session ID",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-pi-restore-"));
    const bin = join(home, ".bun", "bin"),
      agent = join(home, ".pi", "agent");
    const root = join(home, ".pi", "harmony", "sessions"),
      archived = join(root, "archived");
    const cwd = join(home, "project");
    const id = "restore-fixture";
    const name = "2026-12-10T12-00-00-000Z_" + id + ".jsonl";
    const archive = "1796913600000_" + name + ".gz";
    const contents =
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        timestamp: "2026-12-10T12:00:00.000Z",
        cwd,
      }) + "\n";
    try {
      await Promise.all([
        mkdir(bin, { recursive: true }),
        mkdir(agent, { recursive: true, mode: 0o700 }),
        mkdir(archived, { recursive: true, mode: 0o700 }),
        mkdir(cwd),
      ]);
      await Promise.all([
        symlink(process.execPath, join(bin, "bun")),
        symlink(piCli!, join(bin, "pi")),
        writeFile(
          join(agent, "settings.json"),
          JSON.stringify({ packages: [pkg], extensions: [scopeFixture] }),
        ),
        writeFile(
          join(root, "..", "preferences.toml"),
          "version = 1\n[session_retention]\nauto_cleanup = false\n",
          { mode: 0o600 },
        ),
        writeFile(join(archived, archive), gzipSync(contents), { mode: 0o600 }),
      ]);

      const child = spawn(
        "/bin/sh",
        [launcher, "--mode", "rpc", "--no-mcp", "--no-skills"],
        {
          cwd,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            PI_OFFLINE: "1",
            TERM: "dumb",
            HARMONY_BIN: harmonyBin,
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 18_000);
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
      });
      const stream = createInterface({ input: child.stdout });
      const rows = stream[Symbol.asyncIterator]();
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      const seen: SessionRpcEvent[] = [];
      async function until(match: (event: SessionRpcEvent) => boolean) {
        const queued = seen.findIndex(match);
        if (queued >= 0) return seen.splice(queued, 1)[0]!;
        for (;;) {
          const { value, done } = await rows.next();
          if (done)
            throw new Error(
              "Pi did not answer the restore test: " +
                stderr +
                JSON.stringify(seen),
            );
          const event = parseSessionRpcEvent(value);
          if (!event) continue;
          if (match(event)) return event;
          seen.push(event);
        }
      }
      try {
        send({ type: "prompt", id: "select", message: "/session restore" });
        const select = await until(
          (event) =>
            event.method === "select" &&
            (event.title?.includes("Restore") ?? false),
        );
        assert.deepEqual(select.options, [archive, "Cancel"]);
        send({ type: "extension_ui_response", id: select.id, value: archive });
        let confirm = await until(
          (event) =>
            event.method === "confirm" &&
            event.title === "Restore this Harmony session?",
        );
        assert.ok(confirm.message!.includes(name));
        send({
          type: "extension_ui_response",
          id: confirm.id,
          confirmed: false,
        });
        await until(
          (event) => event.type === "response" && event.id === "select",
        );
        assert.deepEqual(await readdir(archived), [archive]);
        assert.ok(!(await readdir(root)).includes(name));

        for (const mode of [
          "cancel-select",
          "cancel-confirm",
          "change-owner",
        ]) {
          send({
            type: "prompt",
            id: mode,
            message: "/fixture-restore-scope " + mode,
          });
          await until(
            (event) =>
              event.method === "notify" &&
              event.message === "RESTORE_SCOPE_CHECKED " + mode,
          );
          await until(
            (event) => event.type === "response" && event.id === mode,
          );
          assert.deepEqual(await readdir(archived), [archive]);
          assert.ok(!(await readdir(root)).includes(name));
        }
        send({
          type: "prompt",
          id: "changed",
          message: "/session restore " + archive,
        });
        confirm = await until(
          (event) =>
            event.method === "confirm" &&
            event.title === "Restore this Harmony session?",
        );
        const changed = gzipSync(contents, { level: 0 });
        await writeFile(join(archived, archive), changed, { mode: 0o600 });
        send({
          type: "extension_ui_response",
          id: confirm.id,
          confirmed: true,
        });
        await until(
          (event) =>
            event.method === "notify" &&
            (event.message?.startsWith("Restore stopped") ?? false),
        );
        await until(
          (event) => event.type === "response" && event.id === "changed",
        );
        assert.deepEqual(await readFile(join(archived, archive)), changed);
        assert.ok(!(await readdir(root)).includes(name));

        send({
          type: "prompt",
          id: "exact",
          message: "/session restore " + archive,
        });
        confirm = await until(
          (event) =>
            event.method === "confirm" &&
            event.title === "Restore this Harmony session?",
        );
        send({
          type: "extension_ui_response",
          id: confirm.id,
          confirmed: true,
        });
        await until(
          (event) =>
            event.method === "notify" &&
            (event.message?.startsWith("Session restored.") ?? false),
        );
        assert.deepEqual(await readdir(archived), []);
        const restored = join(root, name);
        assert.equal(await readFile(restored, "utf8"), contents);

        send({ type: "get_state", id: "before-switch" });
        const previous = await until(
          (event) => event.type === "response" && event.id === "before-switch",
        );
        assert.ok(previous.data?.sessionId);
        assert.notEqual(previous.data.sessionId, id); // Restore did not automatically open a session.
        send({ type: "switch_session", id: "reopen", sessionPath: restored });
        const switched = await until(
          (event) => event.type === "response" && event.id === "reopen",
        );
        assert.equal(switched.success, true);
        send({ type: "get_state", id: "after-switch" });
        const state = await until(
          (event) => event.type === "response" && event.id === "after-switch",
        );
        assert.equal(state.data?.sessionId, id);
      } finally {
        stream.close();
        clearTimeout(timeout);
        child.stdin.end();
        child.kill("SIGTERM");
        await closed;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);
