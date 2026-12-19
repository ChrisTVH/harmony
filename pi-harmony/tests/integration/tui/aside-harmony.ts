import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Harmony shows dynamic project totals and toggles cards from the sidebar menu",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-aside-goal-"));
    const cwd = join(home, "workspace");
    const config = join(home, ".pi", "harmony");
    await mkdir(cwd);
    await mkdir(config, { recursive: true, mode: 0o700 });
    const skill = join(home, ".pi", "agent", "skills", "aside-fixture-skill");
    await mkdir(skill, { recursive: true, mode: 0o700 });
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: aside-fixture-skill\ndescription: Synthetic sidebar skill\n---\nPRIVATE-SKILL-INSTRUCTIONS\n",
      { mode: 0o600 },
    );
    await writeFile(
      join(config, "preferences.toml"),
      "version = 1\n[session_retention]\nauto_cleanup = false\n",
      { mode: 0o600 },
    );
    const objective = "Verify the sidebar";
    let raw = "";
    await using terminal = new Bun.Terminal({
      cols: 115,
      rows: 35,
      data(_terminal, bytes) {
        raw = (raw + Buffer.from(bytes).toString("utf8")).slice(-120_000);
      },
    });
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      TERM: "xterm-256color",
      PI_OFFLINE: "1",
      HARMONY_BIN: harmonyBin,
      HARMONY_REQUIRE_READ_ROOT: "1",
      HARMONY_PRIMARY_AGENT: "harmony",
      HARMONY_READ_ROOT: cwd,
      HARMONY_PROJECT_KNOWLEDGE: "1",
      HARMONY_PERMISSION_RULES: JSON.stringify({
        profile: "harmony",
        profiles: {
          harmony: [
            { action: "knowledge.read", resource: "*", effect: "allow" },
            { action: "knowledge.write", resource: "*", effect: "allow" },
          ],
        },
      }),
    };
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const backend = (
      args: string[],
      input: string,
      extra: Record<string, string> = {},
    ) => {
      const run = Bun.spawnSync([harmonyBin, ...args], {
        cwd,
        env: { ...env, ...extra },
        stdin: new TextEncoder().encode(input),
        stdout: "pipe",
      });
      assert.equal(run.exitCode, 0);
      return run.stdout.toString().trim();
    };
    const body = "PRIVATE-ASIDE-FIXTURE";
    const seed = () => {
      const proof = decodeResponse(
        Buffer.from(
          backend(
            [],
            encodeRequest(
              "scope",
              "permissions.delegation_scope",
              undefined,
              true,
              "Knowledge",
            ),
          ),
        ),
        "scope",
      );
      assert.equal(proof.status, "ok");
      const scope = { HARMONY_KNOWLEDGE_SCOPE: JSON.stringify(proof.result) };
      const put = (tool: string, id: string, state?: string) => {
        const draft = { title: body, body, ...(state && { state }) };
        const value = JSON.parse(
          backend(
            ["--operator-knowledge"],
            JSON.stringify({ tool, params: { action: "create", id, draft } }),
            scope,
          ),
        );
        assert.ok(value.ok, value.error?.code);
      };
      put("plan", "fixture-plan");
      put("todo", "fixture-pending", "pending");
      put("todo", "fixture-done", "completed");
      for (let n = 1; n <= 3; n++) put("notepad", "fixture-note-" + n);
      return put;
    };
    const wait = async (
      predicate: (screen: string) => boolean,
      timeout = 10_000,
    ) => {
      const until = performance.now() + timeout;
      while (child?.exitCode === null && performance.now() < until) {
        if (predicate(stripVTControlCharacters(raw))) return;
        await Bun.sleep(25);
      }
      assert.fail(stripVTControlCharacters(raw).slice(-1800));
    };
    try {
      const put = seed();
      child = Bun.spawn(
        [
          process.execPath,
          piCli!,
          "--agent-dir",
          join(home, ".pi", "agent"),
          "--no-session",
          "--no-extensions",
          "--no-mcp",
          "--tui-mode",
          "fullscreen",
          "-e",
          fileURLToPath(new URL("../../../index.ts", import.meta.url)),
        ],
        { cwd, terminal, env },
      );
      await wait((screen) => /Ask anything|\/ commands/u.test(screen), 30_000);
      raw = "";
      terminal.write("/goal " + objective + "\r");
      await wait((screen) => screen.includes("Criterion 1"));
      terminal.write("A visible status row\r");
      await wait((screen) => screen.includes("Criterion 2"));
      terminal.write("\r");
      await wait((screen) => screen.includes("Created and attached goal"));
      assert.ok(!/0\/1 verified|3 notes/u.test(stripVTControlCharacters(raw)));
      raw = "";
      terminal.resize(140, 35);
      child.kill("SIGWINCH");
      const seen = (text: string) =>
        stripVTControlCharacters(raw).includes(text);
      await wait(
        (screen) => screen.includes("Goals") && screen.includes("0/1 verified"),
      );
      await wait(
        (screen) =>
          ["Knowledge", "1 plan", "2 tasks", "3 notes"].every((row) =>
            screen.includes(row),
          ),
        15_000,
      );
      await wait((screen) =>
        ["Skills", "1 loaded by Pi", "aside-fixture-skill"].every((row) =>
          screen.includes(row),
        ),
      );
      assert.ok(
        !seen("PRIVATE-SKILL-INSTRUCTIONS"),
        "skill instructions must not be shown in the aside",
      );
      assert.ok(!seen(body), "stored knowledge text must not be shown");
      raw = "";
      put("notepad", "fixture-note-4");
      await wait((screen) => screen.includes("4 notes"), 15_000);
      assert.ok(!seen(body), "refresh must still be count-only");
      raw = "";
      terminal.write("/harmony sidebar\r");
      await wait(
        (screen) =>
          screen.includes("Sidebar cards") && screen.includes("▾ Knowledge"),
      );
      raw = "";
      terminal.write("\r");
      await wait((screen) => screen.includes("▸ Knowledge"));
      assert.ok(!seen("4 notes"), "collapsed card should not show its body");
      raw = "";
      terminal.write("/harmony sidebar\r");
      await wait(
        (screen) =>
          screen.includes("Sidebar cards") && screen.includes("▸ Knowledge"),
      );
      raw = "";
      terminal.write("\r");
      await wait(
        (screen) =>
          screen.includes("▾ Knowledge") && screen.includes("4 notes"),
      );
    } finally {
      if (child?.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(750)]);
        if (child.exitCode === null) child.kill();
      }
      await child?.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  85_000,
);
