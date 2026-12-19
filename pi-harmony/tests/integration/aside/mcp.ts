import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piCli } from "../../fixtures/paths.ts";

const extension = fileURLToPath(new URL("./mcp-pi.ts", import.meta.url));
const server = fileURLToPath(
  new URL("../agents/mcp-server.ts", import.meta.url),
);

test.skipIf(!piCli || process.platform !== "linux")(
  "aside lists only connected native MCP names in its session",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-aside-mcp-"));
    const project = join(home, "project");
    const agent = join(home, ".pi", "agent");
    await mkdir(project);
    await mkdir(agent, { recursive: true });
    await writeFile(
      join(agent, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          fresh: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
          },
          second: {
            command: process.execPath,
            args: [server],
            exposure: "direct",
          },
          disabled: {
            enabled: false,
            command: process.execPath,
            args: [server],
          },
          unavailable: { command: join(home, "nonexistent") },
        },
      }),
    );
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 160,
      rows: 30,
      data(_terminal, bytes) {
        screen += Buffer.from(bytes).toString("utf8");
      },
    });
    const child = Bun.spawn(
      [
        process.execPath,
        piCli,
        "--agent-dir",
        agent,
        "--no-session",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "--tui-mode",
        "fullscreen",
        "-e",
        extension,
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
        },
      },
    );
    try {
      const waitFor = async (...names: string[]) => {
        const expected =
          "ASIDE_FIXTURE " +
          JSON.stringify([
            { label: "MCP", rows: [names.length + " connected", ...names] },
          ]);
        const until = performance.now() + 18_000;
        while (
          !screen.includes(expected) &&
          child.exitCode === null &&
          performance.now() < until
        ) {
          await Bun.sleep(350);
          terminal.write("/aside-state\r");
        }
        assert.ok(
          screen.includes(expected),
          JSON.stringify(screen.slice(-4000)),
        );
      };
      await waitFor("fresh", "second");
      await writeFile(
        join(agent, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            reloaded: {
              command: process.execPath,
              args: [server],
              exposure: "direct",
            },
          },
        }),
      );
      terminal.write("/reload\r");
      await waitFor("reloaded");
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  40_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "sidebar preserves Pi’s lazy MCP client in headless RPC",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-aside-lazy-"));
    const marker = join(home, "runtime.json");
    const child = Bun.spawn(
      [
        process.execPath,
        piCli,
        "--mode",
        "rpc",
        "--agent-dir",
        join(home, "agent"),
        "--no-session",
        "--no-skills",
        "--no-context-files",
        "--no-prompt-templates",
        "-e",
        extension,
      ],
      {
        cwd: home,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          HOME: home,
          PATH: process.env.PATH,
          PI_OFFLINE: "1",
          HARMONY_FIXTURE_MCP_MODULE: marker,
          HARMONY_REQUIRE_READ_ROOT: "1",
          HARMONY_PRIMARY_AGENT: "harmony",
        },
      },
    );
    try {
      const until = performance.now() + 15_000;
      let observed: string | undefined;
      while (
        !observed &&
        child.exitCode === null &&
        performance.now() < until
      ) {
        observed = await readFile(marker, "utf8").catch(() => undefined);
        if (!observed) await Bun.sleep(50);
      }
      assert.ok(
        observed,
        "Pi did not publish the fixture’s initialization state",
      );
      assert.deepEqual(JSON.parse(observed), { mode: "rpc", cached: false });
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
      await rm(home, { recursive: true, force: true });
    }
  },
  25_000,
);
