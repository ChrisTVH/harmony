import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const ESC = "\x1b";

for (const cancel of ["allow", "ask", "deny"] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Terminal fullscreen mouse stop honors ${cancel}`,
    async () => {
      assert.ok(piCli);
      const home = await mkdtemp(join(tmpdir(), "harmony-terminal-widget-"));
      let output = "";
      await using terminal = new Bun.Terminal({
        cols: 100,
        rows: 26,
        data(_terminal, bytes) {
          output += Buffer.from(bytes).toString("utf8");
        },
      });
      const child = Bun.spawn(
        [
          process.execPath,
          piCli,
          "--agent-dir",
          join(home, "agent"),
          "--no-session",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--tui-mode",
          "fullscreen",
          "--provider",
          "fixture",
          "--model",
          "terminal-widget-fixture",
          "-e",
          fileURLToPath(new URL("./stop-widget-pi.ts", import.meta.url)),
        ],
        {
          cwd: home,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "xterm-256color",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            HARMONY_TERMINAL_ROOT: home,
            HARMONY_TERMINAL_TRUSTED: "1",
            HARMONY_PERMISSION_RULES: JSON.stringify({
              rules: [
                { action: "terminal.exec", resource: "*", effect: "ask" },
                { action: "terminal.observe", resource: "*", effect: "allow" },
                { action: "terminal.cancel", resource: "*", effect: cancel },
              ],
            }),
          },
        },
      );
      async function waitFor(re: RegExp, from = 0): Promise<RegExpMatchArray> {
        const until = performance.now() + 10_000;
        do {
          const found = output.slice(from).match(re);
          if (found) return found;
          await Bun.sleep(20);
        } while (child.exitCode === null && performance.now() < until);
        assert.fail(
          `Missing ${re}; tail: ${JSON.stringify(output.slice(-1300))}`,
        );
      }
      try {
        // Pi paints each fullscreen row with an absolute cursor address.
        const match = await waitFor(
          new RegExp(
            String.raw`${ESC}\[(\d+);1H${ESC}\[2K(?:${ESC}\[[\d;]*m)*\[Stop #1\]`,
          ),
        );
        const row = Number(match[1]);
        assert.ok(row > 0 && row <= 26);
        const pidPath = join(home, "widget-fixture.pid");
        let pid = 0;
        const until = performance.now() + 3000;
        while (!(pid > 1) && performance.now() < until) {
          pid = Number(await readFile(pidPath, "utf8").catch(() => ""));
          if (!(pid > 1)) await Bun.sleep(20);
        }
        assert.ok(
          Number.isSafeInteger(pid) && pid > 1,
          "the disposable job started",
        );
        assert.ok(process.kill(pid, 0), "the job is alive before the click");
        const start = output.length;
        assert.ok(output.includes("\x1b[?1006h"));
        terminal.write(`\x1b[<0;2;${row}M`);
        await Bun.sleep(100);
        terminal.write(`\x1b[<0;2;${row}m`);
        const expected =
          cancel === "allow"
            ? /(?:Stop requested for Harmony Terminal #1|Harmony Terminal #1: cancelled)/
            : cancel === "ask"
              ? /local policy requires approval/
              : /local policy does not permit stopping/;
        await waitFor(expected, start);
        assert.ok(
          !output.includes("PRIVATE_TERMINAL_FIXTURE"),
          "the operator stop control never renders terminal output",
        );
        if (cancel === "allow")
          await waitFor(/Harmony Terminal #1: cancelled/, start);
        else
          assert.ok(
            process.kill(pid, 0),
            "a blocked click must leave the job alive",
          );
      } finally {
        if (child.exitCode === null) {
          terminal.write("\x04");
          await Promise.race([child.exited, Bun.sleep(750)]);
          if (child.exitCode === null) child.kill();
        }
        await child.exited;
        await rm(home, { recursive: true, force: true });
      }
    },
    25_000,
  );
}
