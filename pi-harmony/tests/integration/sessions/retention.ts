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
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { test } from "bun:test";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import {
  parseSessionRpcEvent,
  type SessionRpcEvent,
} from "../../fixtures/rpc.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const day = 86_400_000;

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi retention confirms startup, coordinates writers, and notifies after automatic deletion",
  async () => {
    const temp = await mkdtemp(join(tmpdir(), "harmony-pi-retention-"));
    const home = join(temp, "home"),
      cwd = join(temp, "project");
    const bin = join(home, ".bun", "bin"),
      agent = join(home, ".pi", "agent");
    const root = join(home, ".pi", "harmony", "sessions"),
      archived = join(root, "archived");
    const marker = join(root, ".retention-preview-ms");
    const id = "fixture-id";
    const name = "2026-12-01T00-00-00-000Z_" + id + ".jsonl";
    const contents =
      JSON.stringify({
        type: "session",
        version: 3,
        id,
        timestamp: "2026-12-01T00:00:00.000Z",
        cwd,
      }) + "\n";
    const prefs = (extra = "") =>
      writeFile(
        join(root, "..", "preferences.toml"),
        "version = 1\n[session_retention]\narchive_after_days = 1\ndelete_after_days = 2\n" +
          extra,
        { mode: 0o600 },
      );
    const send = (child: ReturnType<typeof launch>["child"], request: object) =>
      child.stdin.write(JSON.stringify(request) + "\n");

    function launch(...args: string[]) {
      const child = spawn(
        "/bin/sh",
        [launcher, ...args, "--mode", "rpc", "--no-mcp", "--no-skills"],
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
      let diagnostics = "";
      child.stderr.setEncoding("utf8").on("data", (data) => {
        diagnostics += data;
      });
      const stream = createInterface({ input: child.stdout });
      const lines = stream[Symbol.asyncIterator]();
      // A successful native startup must remain a live writer while the
      // second Pi starts; host load must not silently release its lease.
      const timeout = setTimeout(
        () => child.kill("SIGKILL"),
        args.includes("--native") ? 45_000 : 15_000,
      );
      return {
        child,
        async until(match: (event: SessionRpcEvent) => boolean) {
          const observed: string[] = [];
          while (true) {
            const { value, done } = await lines.next();
            if (done)
              throw new Error(
                "Pi closed before the expected retention event: " +
                  diagnostics +
                  observed.join("\n"),
              );
            observed.push(value);
            const event = parseSessionRpcEvent(value);
            if (!event) continue;
            if (match(event)) return event;
          }
        },
        async close() {
          stream.close();
          clearTimeout(timeout);
          child.stdin.end();
          child.kill("SIGTERM");
          await closed;
        },
      };
    }
    const isConfirm = (event: SessionRpcEvent) =>
      event.method === "confirm" &&
      event.title === "Clean up Harmony sessions?";
    const isNotice = (value: string) => (event: SessionRpcEvent) =>
      event.method === "notify" && (event.message?.includes(value) ?? false);
    const scratch: ReturnType<typeof launch>[] = [];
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
        writeFile(join(root, name), contents, { mode: 0o600 }),
        prefs(),
      ]);
      await utimes(
        join(root, name),
        new Date(),
        new Date(Date.now() - 2 * day),
      );

      let pi = launch();
      scratch.push(pi);
      let request = await pi.until(isConfirm);
      assert.match(request.message!, /Archive 1.*delete 0/);
      send(pi.child, {
        type: "prompt",
        id: "while-reviewing",
        message: "/harmony sessions cleanup",
      });
      await pi.until(
        isNotice("A session retention operation is already in progress."),
      );
      send(pi.child, {
        type: "extension_ui_response",
        id: request.id,
        confirmed: false,
      });
      await pi.close();
      scratch.pop();
      assert.equal(await readFile(join(root, name), "utf8"), contents);
      await unlink(marker);

      await prefs("auto_cleanup = false\n");
      const holder = launch(
        "--native",
        "--session-dir",
        join(temp, "alternate"),
        "--session",
        join(root, name),
      );
      scratch.push(holder);
      send(holder.child, { type: "get_state", id: "holder" });
      await holder.until(
        (event) => event.id === "holder" && event.success === true,
      );
      pi = launch();
      scratch.push(pi);
      send(pi.child, {
        type: "prompt",
        id: "manual",
        message: "/harmony sessions cleanup",
      });
      await pi.until(isNotice("Close the other Harmony Pi windows"));
      assert.ok(
        (await readFile(join(root, name), "utf8")).startsWith(contents),
      );
      await holder.close();
      // Native Pi can persist its startup settings in the explicitly opened transcript.
      const transcript = await readFile(join(root, name), "utf8");
      await utimes(
        join(root, name),
        new Date(),
        new Date(Date.now() - 2 * day),
      );
      send(pi.child, {
        type: "prompt",
        id: "manual-again",
        message: "/harmony sessions cleanup",
      });
      request = await pi.until(isConfirm);
      await prefs("auto_cleanup = false\nconfirm_auto_cleanup = false\n");
      send(pi.child, {
        type: "extension_ui_response",
        id: request.id,
        confirmed: true,
      });
      await pi.until(isNotice("stopped because the reviewed state changed"));
      assert.equal(await readFile(join(root, name), "utf8"), transcript);
      send(pi.child, {
        type: "prompt",
        id: "manual-fresh",
        message: "/harmony sessions cleanup",
      });
      request = await pi.until(isConfirm); // Manual cleanup still confirms.
      send(pi.child, {
        type: "extension_ui_response",
        id: request.id,
        confirmed: true,
      });
      await pi.until(isNotice("archived 1; permanently deleted 0"));
      await pi.close();
      scratch.length = 0;

      const [copy] = await readdir(archived);
      assert.ok(copy);
      assert.equal(
        gunzipSync(await readFile(join(archived, copy))).toString(),
        transcript,
      );
      await writeFile(
        join(archived, String(Date.now() - 3 * day) + "_" + name + ".gz"),
        await readFile(join(archived, copy)),
        { mode: 0o600 },
      );
      await unlink(join(archived, copy));

      await prefs("confirm_auto_cleanup = false\n");
      pi = launch();
      scratch.push(pi);
      await pi.until((event) => {
        assert.equal(isConfirm(event), false);
        return isNotice("archived 0; permanently deleted 1")(event);
      });
      assert.deepEqual(await readdir(archived), []);
    } finally {
      await Promise.all(scratch.map((pi) => pi.close()));
      await rm(temp, { recursive: true, force: true });
    }
  },
  60_000,
);
