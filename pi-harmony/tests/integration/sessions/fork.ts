import assert from "node:assert/strict";
import { test } from "bun:test";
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
import { findRemovableSession } from "../../../src/sessions/session-delete.ts";
import { listLibrarySessions } from "../../../src/sessions/library.ts";
import { WITHHELD } from "../../../src/read/delivery.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const probe = fileURLToPath(new URL("./fork-pi.ts", import.meta.url));

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi's native /fork keeps project policy and redacted history without reusing transient read state",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-fork-"));
    const project = join(home, "project");
    const sessions = join(home, ".pi/harmony/sessions");
    const extensions = join(home, ".pi/agent/extensions");
    const bin = join(home, ".bun/bin");
    const witness = join(home, "fork-witness");
    const parent = join(sessions, "2026-01-01T00-00-00-000Z_fork-parent.jsonl");
    const timestamp = "2026-01-01T00:00:00.000Z";
    const body =
      [
        {
          type: "session",
          version: 3,
          id: "fork-parent",
          timestamp,
          cwd: project,
        },
        {
          type: "message",
          id: "01000001",
          parentId: null,
          timestamp,
          message: {
            role: "user",
            content: "First turn fixture",
            timestamp: 0,
          },
        },
        {
          type: "message",
          id: "01000002",
          parentId: "01000001",
          timestamp,
          message: {
            role: "toolResult",
            toolName: "harmony_read",
            toolCallId: "old-read",
            content: [{ type: "text", text: WITHHELD }],
            details: {
              harmony_read_delivery: "77777777-7777-4777-8777-777777777777",
            },
            isError: false,
            timestamp: 1,
          },
        },
        {
          type: "message",
          id: "01000003",
          parentId: "01000002",
          timestamp,
          message: {
            role: "user",
            content: "Continue from here",
            timestamp: 2,
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n";
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 110,
      rows: 31,
      data(_terminal, bytes) {
        screen += Buffer.from(bytes).toString("utf8");
      },
    });
    try {
      await Promise.all(
        [project, sessions, extensions, bin].map((folder) =>
          mkdir(folder, { recursive: true, mode: 0o700 }),
        ),
      );
      await Promise.all([
        symlink(process.execPath, join(bin, "bun")),
        symlink(piCli, join(bin, "pi")),
        writeFile(
          join(extensions, "fork.ts"),
          "export { default } from " + JSON.stringify(probe) + ";\n",
        ),
        writeFile(parent, body, { mode: 0o600 }),
      ]);
      const child = Bun.spawn(
        [
          "/bin/sh",
          launcher,
          "--tui-mode",
          "regular",
          "--session",
          "fork-parent",
          "--no-mcp",
        ],
        {
          cwd: project,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "xterm-256color",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            FORK_WITNESS: witness,
          },
        },
      );
      const seen = async () =>
        JSON.parse(await readFile(witness, "utf8").catch(() => "{}"));
      const wait = async (predicate: () => boolean | Promise<boolean>) => {
        const until = performance.now() + 20_000;
        while (
          !(await predicate()) &&
          child.exitCode === null &&
          performance.now() < until
        )
          await Bun.sleep(30);
        assert.ok(
          await predicate(),
          "Pi /fork output: " + stripVTControlCharacters(screen).slice(-2400),
        );
      };
      try {
        await wait(() =>
          stripVTControlCharacters(screen).includes(
            "FORK_FIXTURE_READY: startup",
          ),
        );
        const original = await seen();
        assert.equal(original.id, "fork-parent");
        assert.ok(original.rules && original.root === project);
        assert.deepEqual(original.harmonyForkCommands, []);
        terminal.write("/fork\r");
        await wait(() =>
          stripVTControlCharacters(screen).includes("Fork from Message"),
        );
        await Bun.sleep(75);
        terminal.write("\r");
        await wait(async () => (await seen()).reason === "fork");
        const fork = await seen();
        assert.notEqual(fork.id, original.id);
        assert.equal(fork.pid, child.pid);
        assert.equal(fork.cwd, project);
        assert.equal(fork.root, original.root);
        assert.equal(fork.patch, original.patch);
        assert.equal(fork.rules, original.rules);
        assert.deepEqual(fork.harmonyForkCommands, []);
        assert.equal(fork.parent, parent);
        assert.ok(fork.keptReceipt && !fork.protectedReplay);
        assert.equal(await readFile(witness + ".retired", "utf8"), "true");
        const originalJournal = await readFile(parent, "utf8");
        assert.ok(originalJournal.startsWith(body));
        for (const extra of originalJournal
          .slice(body.length)
          .trim()
          .split("\n")
          .filter(Boolean)) {
          assert.ok(
            ["model_change", "thinking_level_change"].includes(
              JSON.parse(extra).type,
            ),
          );
        }
        const journal = await readFile(fork.file, "utf8");
        assert.doesNotMatch(
          journal,
          /SYNTHETIC FORK ONE-TIME FILE CONTENT|Continue from here/,
        );
        const catalog = await listLibrarySessions(home);
        assert.ok(
          catalog.some((item) => item.id === original.id && !item.parent),
        );
        assert.ok(
          catalog.some(
            (item) =>
              item.id === fork.id &&
              item.parent === parent &&
              item.cwd === project,
          ),
        );
        assert.equal(
          await findRemovableSession(home, project, original.id),
          undefined,
        );
        assert.equal(
          await findRemovableSession(home, project, fork.id),
          undefined,
        );
        assert.equal(
          (await readdir(sessions)).filter((name) => name.endsWith(".jsonl"))
            .length,
          2,
        );
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(1000)]);
          if (child.exitCode === null) child.kill("SIGKILL");
        }
        await child.exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  65_000,
);
