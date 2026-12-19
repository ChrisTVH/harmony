import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { piCli } from "../../fixtures/paths.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi /harmony opens an inline hierarchy and runs the same action as typed input",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-menu-"));
    const project = join(home, "project");
    await mkdir(project);
    let output = "";
    await using terminal = new Bun.Terminal({
      rows: 26,
      cols: 96,
      data(_terminal, bytes) {
        output += Buffer.from(bytes).toString("utf8");
      },
    });
    const child = Bun.spawn(
      [
        process.execPath,
        piCli!,
        "--agent-dir",
        join(home, "agent"),
        "--no-session",
        "--no-mcp",
        "--no-skills",
        "--no-extensions",
        "--tui-mode",
        "regular",
        "-e",
        fileURLToPath(new URL("./menu-pi.ts", import.meta.url)),
      ],
      {
        cwd: project,
        terminal,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "xterm-256color",
          PI_OFFLINE: "1",
        },
      },
    );
    const wait = async (text: string) => {
      const deadline = performance.now() + 10_000;
      while (
        !stripVTControlCharacters(output).includes(text) &&
        child.exitCode === null &&
        performance.now() < deadline
      ) {
        await Bun.sleep(20);
      }
      assert.ok(
        stripVTControlCharacters(output).includes(text),
        JSON.stringify(stripVTControlCharacters(output).slice(-1600)),
      );
      output = "";
    };
    const press = async (text: string) => {
      terminal.write(text);
      await Bun.sleep(65);
    };
    try {
      await wait("HARMONY_MENU_READY");
      await press("/har");
      await wait("Browse Harmony operator commands.");
      await press("\r"); // No Tab; accepts the native completion.
      await wait("Preferences");
      await press("\r");
      await wait("Harmony › Preferences");
      await press("\r");
      await wait("Permissive");
      await press("\x1b");
      await wait("Harmony › Preferences");
      await press("\x1b");
      await wait("Knowledge");
      await press("\x1b[B");
      await press("\r");
      await wait("Harmony › Knowledge");
      await press("\r");
      await wait("ARCHIVE_FIXTURE");
      await press("/harmony sessions manage\r");
      await wait("FALLBACK_FIXTURE: opened");
      await press("/harmony preferences");
      await press("\r");
      await wait("Preferences");
      await press("\r");
      await wait("Permissive");
      await press("\r");
      await wait("MODE_FIXTURE: strict");
      await press("/harmony preferences mode permissive");
      await press("\r");
      await wait("MODE_FIXTURE: permissive");
      await press("/harmony memory\r");
      await wait("Global sharing: Off");
      await press("\r");
      await wait("Global sharing: On");
      await press("\r");
      await wait("Global sharing: Off");
      await press("\x1b");
      await wait("› Memory");
      await press("configuration");
      await wait("Configuration");
      await press("\r");
      await wait("CONFIG_FIXTURE: direct");
      await press("\x1b");
    } finally {
      if (child.exitCode === null) {
        terminal.write("/quit\r");
        await Promise.race([child.exited, Bun.sleep(700)]);
        if (child.exitCode === null) child.kill();
      }
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  37_000,
);
