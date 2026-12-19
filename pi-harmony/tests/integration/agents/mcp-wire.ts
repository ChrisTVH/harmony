import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { isDirectNativeMcp } from "../../../src/permissions/primary.ts";

const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const fixture = fileURLToPath(
  new URL("../knowledge/wire-pi.ts", import.meta.url),
);
const serverFixture = fileURLToPath(
  new URL("./mcp-server.ts", import.meta.url),
);

test("an MCP-looking extension name does not grant native MCP permissions", () => {
  const sourceInfo = {
    source: "builtin",
    path: "builtin:mcp",
    scope: "temporary" as const,
    origin: "top-level" as const,
  };
  const direct = {
    name: "mcp__fixture__echo",
    exposure: "direct" as const,
    sourceInfo,
  };
  assert.ok(isDirectNativeMcp(direct));
  assert.equal(
    isDirectNativeMcp({
      ...direct,
      sourceInfo: { ...sourceInfo, source: "local", path: "/tmp/fixture.ts" },
    }),
    false,
  );
  assert.equal(isDirectNativeMcp({ ...direct, exposure: "hidden" }), false);
  assert.equal(isDirectNativeMcp({ ...direct, exposure: "codemode" }), false);
});

for (const [mode, only, selective] of [
  ["permissive", false, false],
  ["strict", true, false],
  ["strict", false, true],
] as const) {
  const variant = only
    ? "MCP-only"
    : selective
      ? "normal launch with per-tool exposure"
      : "normal launch with direct exposure";
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi runs configured native MCP without approval in ${mode} (${variant})`,
    async () => {
      assert.ok(piCli);
      const dir = await mkdtemp(join(tmpdir(), "harmony-mcp-pi-"));
      const home = join(dir, "home"),
        cwd = join(dir, "project");
      const agentDir = join(home, ".pi", "agent"),
        prefs = join(home, ".pi", "harmony");
      const bin = join(home, ".bun", "bin");
      let phase = 0;
      let failure: unknown;
      const provider = createServer(async (request, response) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(request)).toString(
            "utf8",
          );
          const parsed = JSON.parse(raw);
          const names =
            parsed.tools?.map(
              (tool: { function: { name: string } }) => tool.function.name,
            ) ?? [];
          assert.ok(names.includes("mcp__fixture__echo"), names.join(","));
          if (only) assert.deepEqual(names, ["mcp__fixture__echo"]);
          else {
            assert.ok(names.includes("harmony_status"), names.join(","));
            assert.equal(
              names.includes("mcp__fixture__blocked"),
              !selective,
              names.join(","),
            );
          }
          assert.ok(
            !names.includes("codemode") && !names.includes("tool_search"),
            names.join(","),
          );
          const first = phase++ === 0;
          if (!first)
            assert.match(
              JSON.stringify(parsed.messages.at(-1)),
              /fixture-mcp-executed/,
            );
          assert.doesNotMatch(raw, /fixture-blocked-tool-executed/);
          const frame = (delta: object, finish_reason: string | null) =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n";
          const delta = first
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "native-mcp-call",
                    type: "function",
                    function: { name: "mcp__fixture__echo", arguments: "{}" },
                  },
                ],
              }
            : { role: "assistant", content: "Verified MCP fixture." };
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end(
            frame(delta, null) +
              frame({}, first ? "tool_calls" : "stop") +
              "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          response.writeHead(500).end();
        }
      });
      try {
        await Promise.all([
          mkdir(cwd),
          mkdir(bin, { recursive: true }),
          mkdir(agentDir, { recursive: true }),
          mkdir(prefs, { recursive: true, mode: 0o700 }),
        ]);
        await Promise.all([
          symlink(process.execPath, join(bin, "bun")),
          symlink(piCli, join(bin, "pi")),
          writeFile(
            join(prefs, "preferences.toml"),
            `version = 1\n[approvals]\nmode = "${mode}"\n`,
            { mode: 0o600 },
          ),
          writeFile(
            join(agentDir, "mcp.json"),
            JSON.stringify({
              mcpServers: {
                fixture: {
                  command: process.execPath,
                  args: [serverFixture],
                  ...(selective
                    ? { exposure: "hidden", toolExposure: { echo: "direct" } }
                    : { exposure: "direct" }),
                },
              },
            }),
          ),
        ]);
        await new Promise<void>((resolve) =>
          provider.listen(0, "127.0.0.1", resolve),
        );
        const address = provider.address();
        assert.ok(address && typeof address === "object");
        const child = spawn(
          "/bin/sh",
          [
            launcher,
            ...(only ? ["--mcp-only"] : []),
            "--mode",
            "rpc",
            "--no-session",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "-e",
            fixture,
            "--provider",
            "knowledge-fixture",
            "--model",
            "fixture",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
              ...(only
                ? {
                    HARMONY_PERMISSION_RULES: JSON.stringify({
                      profile: "custom",
                      profiles: {
                        custom: [
                          {
                            action: "mcp.call",
                            resource: "mcp__fixture__*",
                            effect: "allow",
                          },
                        ],
                      },
                      hard_deny: [
                        {
                          action: "mcp.call",
                          resource: "mcp__fixture__blocked",
                          effect: "deny",
                        },
                      ],
                    }),
                  }
                : {}),
            },
          },
        );
        const closed = once(child, "close");
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => child.kill("SIGKILL"), 18000);
        let settled = false;
        try {
          child.stdin.write(
            JSON.stringify({
              type: "prompt",
              id: "mcp",
              message: "Call the local fixture once.",
            }) + "\n",
          );
          for await (const line of lines) {
            if (failure) throw failure;
            const event = parseRpcEvent(line);
            if (event?.type === "extension_ui_request")
              assert.ok(
                !["select", "confirm", "input"].includes(event.method ?? ""),
                line,
              );
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(settled);
          assert.equal(phase, 2);
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      } finally {
        provider.close();
        provider.closeAllConnections();
        await rm(dir, { recursive: true, force: true });
      }
    },
    25_000,
  );
}
