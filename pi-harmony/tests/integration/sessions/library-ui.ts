import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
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
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { gzipSync } from "node:zlib";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const probe = fileURLToPath(new URL("./open-project-pi.ts", import.meta.url));
const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const down = "\x1b[B",
  enter = "\r",
  right = "\x1b[C";

for (const fallback of [false, true])
  test.skipIf(!piCli || process.platform !== "linux")(
    fallback
      ? "Pi keeps native session statistics and exposes a browser fallback on an unsupported CLI layout"
      : "Pi /session restores a named archive and requires confirmation to delete it",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "harmony-session-ui-"));
      const bin = join(home, ".bun", "bin"),
        agent = join(home, ".pi", "agent");
      const root = join(home, ".pi", "harmony", "sessions"),
        archiveDir = join(root, "archived");
      const cwd = join(home, "project"),
        extensions = join(agent, "extensions"),
        meta = join(root, ".library");
      const id = "library-restore-fixture",
        name = "2026-12-10T12-00-00-000Z_" + id + ".jsonl";
      const archive = "1796913600000_" + name + ".gz";
      const snapshot = Buffer.from('{"synthetic":"opaque Patch snapshot"}\n');
      const restoredSnapshot = join(root, ".snapshots", id, "journal.json");
      const timestamp = "2026-12-10T12:00:00.000Z";
      const sidecar = (source: string) =>
        "open-" + createHash("sha256").update(source).digest("hex") + ".json";
      const archivedMeta = sidecar(name);
      const orphanMeta = sidecar(name.replace(id, "previous-empty-session"));
      const contents = [
        JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }),
        JSON.stringify({
          type: "session_info",
          id: "1a2b3c4d",
          parentId: null,
          timestamp,
          name: "An archived topic",
        }),
        "",
      ].join("\n");
      const archivedContent = Buffer.concat([
        Buffer.from(
          "HARMONY-SNAPSHOT-1 " +
            Buffer.byteLength(contents) +
            " " +
            snapshot.length +
            " " +
            createHash("sha256").update(snapshot).digest("hex") +
            "\n",
        ),
        Buffer.from(contents),
        snapshot,
      ]);
      let output = "";
      await using terminal = new Bun.Terminal({
        rows: 33,
        cols: 115,
        data(_term, chunk) {
          output += Buffer.from(chunk).toString("utf8");
        },
      });
      let child:
        | {
            readonly exitCode: number | null;
            exited: Promise<number>;
            kill(): void;
          }
        | undefined;
      try {
        await Promise.all([
          mkdir(bin, { recursive: true }),
          mkdir(extensions, { recursive: true, mode: 0o700 }),
          mkdir(archiveDir, { recursive: true, mode: 0o700 }),
          mkdir(cwd),
        ]);
        await mkdir(meta, { mode: 0o700 });
        const entry = fallback ? join(home, "unrecognized-cli.mjs") : piCli!;
        if (fallback)
          await writeFile(entry, "import " + JSON.stringify(piCli) + ";\n", {
            mode: 0o700,
          });
        await Promise.all([
          symlink(process.execPath, join(bin, "bun")),
          symlink(entry, join(bin, "pi")),
          writeFile(
            join(extensions, "library-test.ts"),
            "export { default } from " + JSON.stringify(probe) + ";\n",
          ),
          writeFile(
            join(root, "..", "preferences.toml"),
            "version = 1\n[session_retention]\nauto_cleanup = false\n",
            { mode: 0o600 },
          ),
          writeFile(join(archiveDir, archive), gzipSync(archivedContent), {
            mode: 0o600,
          }),
          writeFile(join(meta, archivedMeta), "{}", { mode: 0o600 }),
          writeFile(join(meta, orphanMeta), "{}", { mode: 0o600 }),
        ]);
        child = Bun.spawn(
          [
            "/bin/sh",
            launcher,
            "--tui-mode",
            "regular",
            "--no-mcp",
            "--no-skills",
          ],
          {
            cwd,
            terminal,
            env: {
              HOME: home,
              PATH: process.env.PATH,
              PI_OFFLINE: "1",
              TERM: "xterm-256color",
              HARMONY_BIN: harmonyBin,
              SESSION_SWITCH_WITNESS: join(home, "witness"),
              SESSION_PRUNE_FIXTURE: "1",
            },
          },
        );
        const wait = async (visible: string, waitMs = 6_000) => {
          const deadline = performance.now() + waitMs;
          while (
            !stripVTControlCharacters(output).includes(visible) &&
            child?.exitCode === null &&
            performance.now() < deadline
          )
            await Bun.sleep(20);
          assert.ok(
            stripVTControlCharacters(output).includes(visible),
            "Missing " +
              JSON.stringify(visible) +
              ": " +
              stripVTControlCharacters(output).slice(-1400),
          );
          output = "";
        };
        const press = async (...keys: string[]) => {
          for (const key of keys) {
            terminal.write(key);
            await Bun.sleep(85);
          }
        };
        const menu = async () => {
          await press("/session" + enter);
          await wait("Current project · project");
          await press(enter);
          await wait("Saved sessions");
        };
        await wait("SWITCH_FIXTURE_READY: project", 20_000);
        if (fallback) {
          await press("/session", enter);
          await wait("Cache Warming");
          await press("/harmony sessions manage", enter);
          await wait("Current project · project");
          await press("\x1b");
          return;
        }
        // Pi chooses the selected command on Enter, after the terminal-input
        // hook would see only /ses. No Tab or already-expanded input here.
        await press("/ses");
        await wait("Open Harmony’s session browser");
        await press(enter);
        await wait("Current project · project");
        assert.deepEqual(await readdir(meta), [archivedMeta]);
        await press(down, down, enter);
        await wait("No completed child sessions");
        await press("\x1b");
        await wait("Current project · project");
        await press("\x1b");
        await press("/session stats", enter);
        await wait("Cache Warming");
        await menu();
        await press(down, enter);
        await wait("An archived topic");
        await press(enter);
        await wait("Restore");
        await press(enter);
        await wait("Restore this session?");
        await press(right, enter);
        await wait("Session restored.");
        assert.equal(await readFile(join(root, name), "utf8"), contents);
        assert.deepEqual(await readdir(archiveDir), []);
        assert.deepEqual(await readFile(restoredSnapshot), snapshot);

        const selectDelete = async () => {
          await menu();
          await press(enter);
          await wait("An archived topic");
          await press(enter);
          await wait("Delete");
          await press(down, down, down, enter);
          await wait("Permanently delete this session?");
        };
        await selectDelete();
        await press(enter); // No is selected by default.
        assert.equal(await readFile(join(root, name), "utf8"), contents);
        await selectDelete();
        await press(right, enter);
        await wait("Session deleted.");
        assert.ok(!(await readdir(root)).includes(name));
        await assert.rejects(readFile(restoredSnapshot), { code: "ENOENT" });
        assert.deepEqual(await readdir(meta), []);
      } finally {
        if (child?.exitCode === null) {
          terminal.write("/quit\r");
          await Promise.race([child.exited, Bun.sleep(600)]);
          if (child.exitCode === null) child.kill();
        }
        await child?.exited;
        await rm(home, { recursive: true, force: true });
      }
    },
    45_000,
  );
