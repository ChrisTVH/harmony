import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { welcomeGeometry } from "../../../src/tui/components/welcome.ts";
import { piCli } from "../../fixtures/paths.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "native terminal output and operator panels share the Harmony welcome column",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-welcome-output-"));
    const cwd = join(home, "project");
    const file = join(home, "screen.json");
    await mkdir(cwd);
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 115,
      rows: 35,
      data(_terminal, bytes) {
        screen = (screen + Buffer.from(bytes).toString("utf8")).slice(-120_000);
      },
    });
    const child = Bun.spawn(
      [
        process.execPath,
        piCli!,
        "--agent-dir",
        join(home, "agent"),
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "--tui-mode",
        "fullscreen",
        "--provider",
        "output-fixture",
        "--model",
        "fixture",
        "-e",
        fileURLToPath(new URL("./welcome-output-pi.ts", import.meta.url)),
      ],
      {
        cwd,
        terminal,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "xterm-256color",
          PI_OFFLINE: "1",
          HARMONY_REQUIRE_READ_ROOT: "1",
          HARMONY_PRIMARY_AGENT: "harmony",
          OUTPUT_FIXTURE_FILE: file,
        },
      },
    );
    const wait = async (
      predicate: () => boolean | Promise<boolean>,
      timeout = 12_000,
    ) => {
      const until = performance.now() + timeout;
      while (child.exitCode === null && performance.now() < until) {
        if (await predicate()) return;
        await Bun.sleep(30);
      }
      assert.fail(stripTerminalSequences(screen).slice(-2500));
    };
    const shows = (value: string) =>
      stripTerminalSequences(screen).includes(value);
    const capture = async (tag: string) => {
      let frame:
        | {
            tag: string;
            width: number;
            welcome: boolean;
            lines: string[];
            viewport: string[];
          }
        | undefined;
      terminal.write("/output-fixture " + tag + "\r");
      await wait(async () => {
        try {
          frame = JSON.parse(await readFile(file, "utf8"));
          return frame?.tag === tag;
        } catch {
          return false;
        }
      });
      assert.ok(frame?.welcome);
      return {
        width: frame.width,
        rows: frame.lines.map(stripTerminalSequences),
        viewport: frame.viewport.map(stripTerminalSequences),
      };
    };
    const column = (rows: string[], label: string) => {
      const row = rows.find((line) => line.includes(label));
      assert.ok(row, "Missing " + label + " in " + JSON.stringify(rows));
      return row.indexOf(label);
    };
    try {
      await wait(() => shows("OUTPUT_READY"), 30_000);
      terminal.write("!printf 'WELCOME_SHELL\\n  WELCOME_INDENT\\n'\r");
      // Capture after actual execution, not merely when the prompt echoes.
      await wait(() =>
        /WELCOME_SHELL[^\\]* {2}WELCOME_INDENT/u.test(
          stripTerminalSequences(screen),
        ),
      );
      const compact = await capture("compact");
      const left = welcomeGeometry(compact.width, 35)!.left;
      assert.ok(column(compact.rows, "$ printf") >= left);
      const shellBody = compact.rows.filter((row) => !row.includes("$ printf"));
      assert.equal(
        column(shellBody, "WELCOME_INDENT") -
          column(shellBody, "WELCOME_SHELL"),
        2,
      );
      assert.ok(compact.rows.some((row) => row.indexOf("─") === left));
      terminal.resize(160, 35);
      child.kill("SIGWINCH");
      await wait(() => shows("OUTPUT_ASIDE"));
      terminal.write("!!printf 'PRIVATE_SHELL\\n'; false\r");
      await wait(() => shows("(exit 1)"));
      terminal.write("/session\r");
      await Bun.sleep(150);
      terminal.write("/hotkeys\r");
      await Bun.sleep(150);
      const wide = await capture("notices");
      const wideLeft = welcomeGeometry(wide.width, 35)!.left;
      assert.ok(wide.width < 160, "the sidebar consumes columns");
      assert.ok(
        wide.viewport.some(
          (line) => line.indexOf("OUTPUT_ASIDE") >= wide.width,
        ),
      );
      assert.ok(column(wide.rows, "$ printf 'PRIVATE_SHELL") >= wideLeft);
      assert.equal(column(wide.rows, "Session Info"), wideLeft);
      assert.equal(column(wide.rows, "Keyboard Shortcuts"), wideLeft);
      assert.equal(column(wide.rows, "Warning: WARNING_WITNESS"), wideLeft);
      assert.equal(column(wide.rows, "Error: ERROR_WITNESS"), wideLeft);
      assert.equal(column(wide.rows, "  WARNING_CONTINUATION"), wideLeft);
      assert.equal(column(wide.rows, "  ERROR_CONTINUATION"), wideLeft);
      assert.ok(wide.rows.some((row) => row.indexOf("─") === wideLeft));
      terminal.write("!printf 'SHELL_ROW_%s\\n' $(seq 1 30)\r");
      await wait(() => shows("more lines"));
      const collapsed = await capture("collapsed");
      assert.ok(!collapsed.rows.some((row) => row.trim() === "SHELL_ROW_1"));
      assert.ok(collapsed.rows.some((row) => row.trim() === "SHELL_ROW_30"));
      terminal.write("\x0f");
      await Bun.sleep(150);
      const expanded = await capture("expanded");
      assert.ok(column(expanded.rows, "SHELL_ROW_1") >= wideLeft);
      assert.ok(expanded.rows.some((row) => row.trim() === "SHELL_ROW_30"));
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(750)]);
        if (child.exitCode === null) child.kill();
      }
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  65_000,
);
