import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  chmod,
  copyFile,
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
import { standardSwitchArgs } from "../../../src/sessions/open.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const probe = fileURLToPath(new URL("./open-project-pi.ts", import.meta.url));

test("cross-project reopen never discards explicit launch restrictions", () => {
  const standard = [
    "--no-builtin-tools",
    "--exclude-tools",
    "read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search",
  ];
  const file = "/private/session-a.jsonl";
  const id = "session-a";
  assert.deepEqual(
    standardSwitchArgs(
      [...standard, "--session", file, "--tui-mode", "regular"],
      id,
      file,
    ),
    ["--tui-mode", "regular"],
  );
  assert.deepEqual(
    standardSwitchArgs([...standard, "--continue"], id, file),
    [],
  );
  for (const flags of [
    ["--continue", "--session", file],
    ["-c", "--no-approve"],
    ["--no-approve"],
    ["--model", "fixture"],
    ["--session-dir", "/custom"],
    ["--session", "/different/session.jsonl"],
    ["--session", "missing"],
    ["--no-mcp"],
    ["unexpected prompt"],
  ])
    assert.equal(
      standardSwitchArgs([...standard, ...flags], id, file),
      undefined,
    );
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi /session reopens another project through the standard launcher",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-switch-"));
    const folderA = join(home, "project-a");
    const folderB = join(home, "project-b");
    const sessions = join(home, ".pi/harmony/sessions");
    const agent = join(home, ".pi/agent");
    const bin = join(home, ".local/bin");
    const runtime = join(home, ".bun/bin");
    const installed = join(bin, "pi");
    const witness = join(home, "witness");
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 110,
      rows: 34,
      data(_terminal, bytes) {
        screen += Buffer.from(bytes).toString("utf8");
      },
    });
    try {
      await Promise.all(
        [
          folderA,
          folderB,
          sessions,
          join(agent, "extensions"),
          bin,
          runtime,
        ].map((folder) => mkdir(folder, { recursive: true, mode: 0o700 })),
      );
      await Promise.all([
        copyFile(launcher, installed),
        symlink(process.execPath, join(runtime, "bun")),
        symlink(piCli, join(runtime, "pi")),
        symlink(harmonyBin, join(bin, "harmony")),
        writeFile(
          join(agent, "extensions/switch.ts"),
          "export { default } from " + JSON.stringify(probe) + ";\n",
        ),
      ]);
      await chmod(installed, 0o700);
      const timestamp = "2026-01-01T00:00:00.000Z";
      const writeSession = (id: string, cwd: string, name: string) =>
        writeFile(
          join(sessions, "2026-01-01T00-00-00-000Z_" + id + ".jsonl"),
          [
            { type: "session", version: 3, id, timestamp, cwd },
            {
              type: "message",
              id: "abc01234",
              parentId: null,
              timestamp,
              message: {
                role: "user",
                content: "Synthetic topic",
                timestamp: 0,
              },
            },
            {
              type: "session_info",
              id: "def05678",
              parentId: "abc01234",
              timestamp,
              name,
            },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n",
          { mode: 0o600 },
        );
      await writeSession("session-a", folderA, "Topic A");
      await writeSession("session-b", folderB, "Topic B");
      const child = Bun.spawn(
        [installed, "--tui-mode", "regular", "--session", "session-a"],
        {
          cwd: folderA,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "xterm-256color",
            PI_OFFLINE: "1",
            SESSION_SWITCH_WITNESS: witness,
            SESSION_CHILD_FIXTURE: "session-b",
          },
        },
      );
      const seen = async () =>
        JSON.parse(await readFile(witness, "utf8").catch(() => "{}"));
      const wait = async (check: () => boolean | Promise<boolean>) => {
        const until = performance.now() + 22_000;
        while (
          !(await check()) &&
          child.exitCode === null &&
          performance.now() < until
        )
          await Bun.sleep(30);
        assert.ok(
          await check(),
          `Exit ${child.exitCode}; witness ${JSON.stringify(await seen())}; output tail: ${JSON.stringify(stripVTControlCharacters(screen).slice(-2500))}`,
        );
      };
      const rendered = (line: string) =>
        wait(() => stripVTControlCharacters(screen).includes(line));
      const press = (key: string) => {
        terminal.write(key);
      };
      async function openNamedOther(project: string, title: string) {
        screen = "";
        press("/session");
        await Bun.sleep(80);
        press("\r");
        await rendered("Other projects");
        press("\x1b[B");
        await Bun.sleep(45);
        press("\r");
        await rendered("Sessions › Other projects");
        press("\r");
        await rendered("Sessions › Other projects › " + project);
        press("\r");
        await rendered("Saved sessions");
        await rendered(title);
        press("\r");
        await rendered("Saved sessions › " + title);
        press("\r");
        await rendered("Open this session in another project?");
        press("\x1b[C");
        await Bun.sleep(45);
        press("\r");
      }
      try {
        await wait(async () => (await seen()).id === "session-a");
        await rendered("SWITCH_FIXTURE_READY: project-a");
        screen = "";
        press("/new\r");
        await wait(async () => {
          const current = await seen();
          return current.id && current.id !== "session-a";
        });
        await rendered("SWITCH_FIXTURE_READY: project-a");
        const emptyId = (await seen()).id;
        assert.ok(
          !(await readdir(sessions)).some((name) =>
            name.endsWith("_" + emptyId + ".jsonl"),
          ),
        );
        await openNamedOther("project-b", "Topic B");
        await wait(async () => (await seen()).id === "session-b");
        assert.deepEqual(await seen(), {
          pid: child.pid,
          id: "session-b",
          cwd: folderB,
          root: folderB,
          patch: folderB,
        });
        await rendered("SWITCH_FIXTURE_READY: project-b");
        screen = "";
        press("/session");
        await Bun.sleep(100);
        press("\r");
        await rendered("Children of current session");
        const key = async (value: string) => {
          press(value);
          await Bun.sleep(85);
        };
        await key("\x1b[B");
        await key("\x1b[B");
        await key("\r");
        await rendered("Synthetic child topic");
        screen = "";
        await key("\r");
        await rendered("Child session · Read-only");
        screen = "";
        await key("\x1b");
        await rendered("Synthetic child topic");
        screen = "";
        await key("\x1b");
        await rendered("Children of current session");
        await key("\x1b");
        await openNamedOther("project-a", "Topic A");
        await wait(async () => (await seen()).id === "session-a");
        assert.deepEqual(await seen(), {
          pid: child.pid,
          id: "session-a",
          cwd: folderA,
          root: folderA,
          patch: folderA,
        });
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(1200)]);
          if (child.exitCode === null) child.kill("SIGKILL");
        }
        await child.exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  85_000,
);
