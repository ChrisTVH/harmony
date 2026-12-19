import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi Preferences and Permissions edit saved values and preserve scope",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-preferences-editor-"));
    const cwd = join(home, "project");
    const state = join(home, ".pi", "harmony");
    const file = join(state, "preferences.toml");
    const project =
      "[[projects]]\nroot = " +
      JSON.stringify(cwd) +
      "\n[projects.review]\npatch = true\n";
    const baseline =
      "version = 1\n[features]\nmemory = true # keep comment\nknowledge = false\n" +
      project;
    await mkdir(cwd);
    await mkdir(state, { mode: 0o700, recursive: true });
    await writeFile(file, baseline, { mode: 0o600 });
    // The real backend commits the first save, but the transport loses its receipt.
    const wrapper = join(home, "operator");
    await symlink(harmonyBin, join(home, "backend"));
    await writeFile(
      wrapper,
      [
        "#!/bin/sh",
        'if [ "$1" != "--operator-edit-preferences" ]; then exec "$HOME/backend" "$@"; fi',
        "request=$(cat) || exit 1",
        'case "$request" in',
        "  *save*)",
        '    printf x >> "$HOME/save-count" || exit 1',
        '    if [ ! -e "$HOME/receipt-dropped" ]; then',
        '      printf %s "$request" | "$HOME/backend" "$@" >/dev/null || exit 1',
        '      touch "$HOME/receipt-dropped"; exit 1',
        "    fi;;",
        "esac",
        'printf %s "$request" | "$HOME/backend" "$@"',
      ].join("\n"),
      { mode: 0o700 },
    );
    let output = "";
    await using terminal = new Bun.Terminal({
      rows: 34,
      cols: 115,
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
        fileURLToPath(new URL("./editor-pi.ts", import.meta.url)),
      ],
      {
        cwd,
        terminal,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          TERM: "xterm-256color",
          PI_OFFLINE: "1",
          HARMONY_BIN: wrapper,
        },
      },
    );
    const press = async (input: string) => {
      terminal.write(input);
      await Bun.sleep(70);
    };
    async function wait(predicate: (screen: string) => boolean) {
      const deadline = performance.now() + 8_000;
      while (
        !predicate(stripVTControlCharacters(output)) &&
        child.exitCode === null &&
        performance.now() < deadline
      ) {
        await Bun.sleep(25);
      }
      assert.ok(
        predicate(stripVTControlCharacters(output)),
        stripVTControlCharacters(output).slice(-1800),
      );
      output = "";
    }
    const see = (text: string) => wait((screen) => screen.includes(text));
    try {
      await see("PREFERENCES_EDITOR_READY");
      await press("/harmony permissions\r");
      await wait((screen) =>
        [
          "Default permissions",
          "Saved approvals",
          "Revoke a saved approval",
        ].every((row) => screen.includes(row)),
      );
      await press("\r");
      await see("Current behavior · this session");
      await press("\r");
      await wait(
        (screen) =>
          screen.includes("Approval mode: permissive (global)") &&
          screen.includes("Change project files: Keep optional review") &&
          screen.includes("Directory listings: Optional review may be skipped"),
      );
      await press("\x1b");
      await see("› Current behavior");
      await press("\x1b[B\r");
      await wait((screen) =>
        /Keep optional review: Directory listings\s+Off/u.test(screen),
      );
      await press("Directory listings");
      await press("\r");
      await see("Save this Harmony preference?");
      await press("\x1b");
      await wait((screen) =>
        /› Keep optional review: Directory listings\s+Off/u.test(screen),
      );
      assert.equal(await readFile(file, "utf8"), baseline);
      await press("\r");
      await see("Save this Harmony preference?");
      await press("\x1b[B\r");
      await wait(
        (screen) =>
          /› Keep optional review: Directory listings\s+On/u.test(screen) &&
          screen.includes("LIVE_DIRECTORY_REVIEW_ON") &&
          screen.includes("The save was not confirmed."),
      );
      assert.equal(await readFile(join(home, "save-count"), "utf8"), "x");
      const saved = await readFile(file, "utf8");
      assert.ok(saved.includes("discovery = true") && saved.includes(project));
      await press("\x1b");
      await see("› Approvals");
      await press("\x1b");
      await see("› Default permissions");
      await press("\x1b");
      await see("Esc Close");
      await press("\x1b");
      await press("/harmony preferences\r");
      await wait(
        (screen) =>
          screen.includes("Approval mode · this session") &&
          [
            "Approvals",
            "Remembering and review",
            "Tools",
            "Harness",
            "Features",
            "Session retention",
            "Knowledge retention",
          ].every((group) => screen.includes(group)) &&
          screen.includes("All projects"),
      );
      await press("Features");
      await press("\r");
      await wait((screen) => /Memory availability\s+On/u.test(screen));
      await press("\x1b[B");
      await press("\r");
      await wait(
        (screen) =>
          /› Knowledge availability\s+On/u.test(screen) &&
          screen.includes("Preferences › Features") &&
          screen.includes("Esc Back"),
      );
      const expected = saved.replace("knowledge = false", "knowledge = true");
      assert.equal(await readFile(file, "utf8"), expected);
      await press("\x1b");
      await see("› Features");
      await press("Harness");
      await press("\r");
      await wait((screen) =>
        /Show sidebar on wide terminals\s+On/u.test(screen),
      );
      await press("Show sidebar");
      await press("\r");
      await wait((screen) =>
        /Show sidebar on wide terminals\s+Off/u.test(screen),
      );
      assert.match(await readFile(file, "utf8"), /show_sidebar\s*=\s*false/u);
      await press("\r");
      await wait((screen) =>
        /Show sidebar on wide terminals\s+On/u.test(screen),
      );
      const afterSidebar = await readFile(file, "utf8");
      assert.match(afterSidebar, /show_sidebar\s*=\s*true/u);
      assert.ok(afterSidebar.includes(project));
      await press("\x1b");
      await see("› Harness");
      await press("Tools");
      await press("\r");
      await wait((screen) =>
        /System tools inside isolated Terminal \(permissive only\)\s+Off/u.test(
          screen,
        ),
      );
      await press("System tools");
      await press("\r");
      await wait((screen) =>
        /System tools inside isolated Terminal \(permissive only\)\s+On/u.test(
          screen,
        ),
      );
      assert.match(
        await readFile(file, "utf8"),
        /system_toolchain\s*=\s*true/u,
      );
      await press("\r");
      await wait((screen) =>
        /System tools inside isolated Terminal \(permissive only\)\s+Off/u.test(
          screen,
        ),
      );
      const restored = await readFile(file, "utf8");
      assert.match(restored, /system_toolchain\s*=\s*false/u);
      await press("\x1b");
      await see("› Tools");
      await press("Approval mode");
      await press("\r");
      await see("permissive");
      await press("\x1b[B");
      await press("\r");
      await see("Harmony approval mode: strict (this session)");
      assert.equal(await readFile(file, "utf8"), restored);
    } finally {
      if (child.exitCode === null) {
        terminal.write("\x03");
        await Bun.sleep(120);
        terminal.write("/quit\r");
        await Promise.race([child.exited, Bun.sleep(700)]);
        if (child.exitCode === null) child.kill();
      }
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  80_000,
);
