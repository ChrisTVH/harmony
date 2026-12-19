import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { piCli } from "../../fixtures/paths.ts";
import { ASIDE_WIDTH } from "../../../src/tui/aside/render.ts";

for (const mode of ["fullscreen", "regular"])
  test.skipIf(!piCli || process.platform !== "linux")(
    "native Pi keeps the aside within the " + mode + " layout",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "harmony-aside-"));
      const project = join(home, "project");
      const fixture = join(home, "screen.json");
      await mkdir(project);
      let screen = "";
      await using terminal = new Bun.Terminal({
        cols: 115,
        rows: 35,
        data(_terminal, bytes) {
          screen += Buffer.from(bytes).toString("utf8");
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
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--tui-mode",
          mode,
          "--provider",
          "aside-fixture",
          "--model",
          "fixture",
          "-e",
          fileURLToPath(new URL("./aside-pi.ts", import.meta.url)),
        ],
        {
          cwd: project,
          terminal,
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "xterm-256color",
            PI_OFFLINE: "1",
            HARMONY_REQUIRE_READ_ROOT: "1",
            HARMONY_PRIMARY_AGENT: "harmony",
            ASIDE_FIXTURE_FILE: fixture,
          },
        },
      );
      const waitFor = async (
        predicate: () => boolean | Promise<boolean>,
        timeout: number,
      ) => {
        const until = performance.now() + timeout;
        while (child.exitCode === null && performance.now() < until) {
          if (await predicate()) return;
          await Bun.sleep(30);
        }
        assert.fail("Output tail: " + JSON.stringify(screen.slice(-1500)));
      };
      let eligibility: boolean[] = [];
      const capture = async (command: string, columns: number) => {
        await rm(fixture, { force: true });
        terminal.write("/aside-fixture " + command + "\r");
        let content:
          | {
              command: string;
              columns: number;
              rows: string[];
              eligibility: boolean[];
            }
          | undefined;
        await waitFor(async () => {
          const text = await readFile(fixture, "utf8").catch(() => "");
          if (!text) return false;
          try {
            content = JSON.parse(text);
          } catch {
            return false;
          }
          return content?.command === command;
        }, 10_000);
        assert.equal(content?.columns, columns);
        eligibility = content!.eligibility;
        return content!.rows.map(stripTerminalSequences);
      };
      const modalBounds = async (
        command: string,
        columns: number,
        col: number,
      ) => {
        await waitFor(async () => {
          try {
            const result = JSON.parse(await readFile(fixture, "utf8"));
            return (
              result.command === command &&
              result.columns === columns &&
              result.bounds?.col === col &&
              result.bounds.width === 86
            );
          } catch {
            return false;
          }
        }, 5_000);
      };
      try {
        await waitFor(() => screen.includes("ASIDE_FIXTURE_READY"), 30_000);
        assert.ok(
          !(await capture("compact", 115)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        terminal.resize(140, 35);
        child.kill("SIGWINCH");
        if (mode === "fullscreen")
          await waitFor(() => screen.includes("ASIDE_WITNESS"), 10_000);
        else await Bun.sleep(150);
        const wide = await capture("wide", 140);
        assert.equal(
          wide.some((line) => line.includes("ASIDE_WITNESS")),
          mode === "fullscreen",
        );
        assert.deepEqual(eligibility, mode === "fullscreen" ? [true] : []);
        await rm(fixture, { force: true });
        terminal.write("/aside-fixture modal\r");
        await modalBounds(
          "modal",
          140,
          Math.floor(
            (140 - 86 - (mode === "fullscreen" ? ASIDE_WIDTH : 0)) / 2,
          ),
        );
        terminal.write("\x1b");
        await Bun.sleep(250);
        if (mode === "regular") return;
        assert.ok(wide.some((line) => line.indexOf("ASIDE_WITNESS") === 112));
        assert.ok(
          (await capture("after-modal", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        const full = await capture("many", 140);
        for (const label of [
          "2 plans",
          "3 tasks",
          "4 notes",
          "1 draft",
          "Value 4:3",
        ]) {
          assert.ok(
            full.some((line) => line.includes(label)),
            label,
          );
        }
        const tree = await capture("tree", 140);
        for (const label of [
          "Skills",
          "photon-edit",
          "Secondary sessions",
          "├─ lead",
          "│  └─ followup",
          "└─ sibling",
        ]) {
          assert.ok(
            tree.some((line) => line.includes(label)),
            label,
          );
        }
        const skillsRow =
          tree.findIndex((line) => line.includes("▾ Skills")) + 1;
        assert.ok(skillsRow > 0);
        const mouseX = 113;
        // Pi retains the press target across SIGWINCH even if this screen
        // coordinate is now in the transcript rather than the sidebar.
        terminal.write(`\x1b[<0;${mouseX};${skillsRow}M`);
        await Bun.sleep(80);
        terminal.resize(155, 35);
        child.kill("SIGWINCH");
        const wider = await capture("resize-pressed", 155);
        assert.ok(wider.some((line) => line.includes("photon-edit")));
        terminal.write(`\x1b[<0;${mouseX};${skillsRow}m`);
        await Bun.sleep(80);
        assert.ok(
          (await capture("released-after-resize", 155)).some((line) =>
            line.includes("photon-edit"),
          ),
        );
        terminal.resize(140, 35);
        child.kill("SIGWINCH");
        await Bun.sleep(150);
        await capture("reset-width", 140);
        let start = screen.length;
        terminal.write(`\x1b[<35;${mouseX};${skillsRow}M`);
        await waitFor(
          () =>
            stripTerminalSequences(screen.slice(start)).includes("▼ Skills"),
          10_000,
        );
        await waitFor(
          () =>
            stripTerminalSequences(screen.slice(start)).includes("▾ Skills"),
          10_000,
        );
        start = screen.length;
        terminal.write(`\x1b[<35;${mouseX + 1};${skillsRow}M`);
        await Bun.sleep(240);
        assert.ok(
          !stripTerminalSequences(screen.slice(start)).includes("▼ Skills"),
        );
        terminal.write(`\x1b[<35;2;${skillsRow}M`);
        start = screen.length;
        terminal.write(`\x1b[<35;${mouseX};${skillsRow}M`);
        await waitFor(
          () =>
            stripTerminalSequences(screen.slice(start)).includes("▼ Skills"),
          10_000,
        );
        const click = async (row: number, title: string) => {
          assert.ok(row > 0);
          const before = screen.length;
          terminal.write(`\x1b[<0;${mouseX};${row}M`);
          // A real gesture has distinct press and release events. Wait
          // for Pi's own repaint before submitting the fixture command.
          await Bun.sleep(40);
          terminal.write(`\x1b[<0;${mouseX};${row}m`);
          await waitFor(
            () => stripTerminalSequences(screen.slice(before)).includes(title),
            10_000,
          );
        };
        await click(skillsRow, "▸ Skills");
        const closed = await capture("collapsed", 140);
        assert.ok(closed.some((line) => line.includes("▸ Skills")));
        assert.ok(!closed.some((line) => line.includes("photon-edit")));
        assert.ok(closed.some((line) => line.includes("│  └─ followup")));
        await click(
          closed.findIndex((line) => line.includes("▸ Skills")) + 1,
          "▾ Skills",
        );
        assert.ok(
          (await capture("expanded", 140)).some((line) =>
            line.includes("photon-edit"),
          ),
        );
        assert.ok(
          !(await capture("off", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        assert.ok(
          (await capture("on", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        assert.ok(
          !(await capture("empty", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        assert.deepEqual(eligibility, [true, false, true]);
        screen = "";
        assert.ok(
          !(await capture("later", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        await waitFor(() => screen.includes("ASIDE_WITNESS"), 10_000);
        terminal.resize(115, 35);
        child.kill("SIGWINCH");
        await Bun.sleep(150);
        assert.ok(
          !(await capture("compact-again", 115)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        assert.deepEqual(eligibility, [true, false, true, false]);
        terminal.write("/aside-fixture modal\r");
        await modalBounds("modal", 115, Math.floor((115 - 86) / 2));
        terminal.resize(140, 35);
        child.kill("SIGWINCH");
        await modalBounds(
          "modal",
          140,
          Math.floor((140 - ASIDE_WIDTH - 86) / 2),
        );
        terminal.resize(115, 35);
        child.kill("SIGWINCH");
        await modalBounds("modal", 115, Math.floor((115 - 86) / 2));
        terminal.write("\x1b");
        await Bun.sleep(250);
        terminal.resize(140, 35);
        child.kill("SIGWINCH");
        assert.ok(
          (await capture("wide-again", 140)).some((line) =>
            line.includes("ASIDE_WITNESS"),
          ),
        );
        terminal.write("/aside-fixture edge-modal\r");
        await modalBounds("edge-modal", 140, 3);
        terminal.write("\x1b");
        await Bun.sleep(250);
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
    120_000,
  );
