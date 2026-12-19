import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi groups authorized workspace reads without opening a review in a group",
  async () => {
    assert.ok(piCli);
    const sandbox = await mkdtemp(join(tmpdir(), "harmony-query-group-"));
    const home = join(sandbox, "home"),
      cwd = join(sandbox, "project");
    await mkdir(home);
    await mkdir(join(cwd, "review"), { recursive: true });
    for (const [path, content] of [
      ["public.txt", "fixture-public-body"],
      ["review.txt", "synthetic-private-body"],
      ["denied.txt", "synthetic-denied-body"],
      ["review/secret-name.txt", "synthetic-private-body"],
    ] as const) {
      await writeFile(join(cwd, path), content);
    }

    type Call = readonly [name: string, args: object, expected: RegExp];
    const find: Call = [
      "harmony_find",
      { pattern: "public.txt", limit: 100 },
      /public\.txt/u,
    ];
    const standaloneNotice = /single top-level tool call/u;
    const groups: Call[][] = [
      [
        ["harmony_ls", { path: ".", limit: 100 }, /public\.txt/u],
        find,
        ["harmony_read", { path: "public.txt" }, /fixture-public-body/u],
        [
          "harmony_grep",
          { path: "public.txt", pattern: "fixture-public-body", literal: true },
          /fixture-public-body/u,
        ],
        [
          "harmony_check_patch_syntax",
          {
            patchText:
              "*** Begin Patch\n*** Add File: not-created.txt\n+Proof only\n*** End Patch",
          },
          /no files were checked or changed/u,
        ],
      ],
      [
        ["harmony_ls", { path: "review" }, /Retry harmony_ls alone/u],
        find,
        ["harmony_read", { path: "review.txt" }, /Retry harmony_read alone/u],
        ["harmony_read", { path: "denied.txt" }, /denied by the local policy/u],
      ],
      [
        [
          "harmony_read",
          { path: "/tmp/harmony/fixture.txt" },
          /single top-level tool call|file content was not retained/u,
        ],
        ["harmony_find", { pattern: "public.txt" }, standaloneNotice],
      ],
    ];
    const policy = JSON.stringify({
      profile: "local",
      profiles: {
        local: [
          { action: "read", resource: "*", effect: "allow" },
          { action: "discover", resource: "*", effect: "allow" },
          { action: "patch.syntax", resource: "patch", effect: "allow" },
          { action: "discover", resource: "review", effect: "ask" },
          { action: "read", resource: "review.txt", effect: "ask" },
          { action: "read", resource: "denied.txt", effect: "deny" },
        ],
      },
    });

    let index = 0;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        const bytes = Buffer.concat(await Array.fromAsync(req)).toString(
          "utf8",
        );
        assert.doesNotMatch(
          bytes,
          /synthetic-(?:private|denied)-body|secret-name\.txt/u,
        );
        const messages = JSON.parse(bytes).messages as {
          role: string;
          tool_call_id?: string;
          content: unknown;
        }[];
        const previous = groups[index - 1];
        if (previous)
          for (const [i, call] of previous.entries()) {
            const result = messages.find(
              (msg) =>
                msg.role === "tool" &&
                msg.tool_call_id === `group-${index - 1}-${i}`,
            );
            assert.ok(result, `No result for group ${index - 1}, call ${i}`);
            assert.match(JSON.stringify(result.content), call[2]);
          }
        const frame = (delta: object, finish_reason: string | null) =>
          `data: ${JSON.stringify({
            id: "workspace-group",
            object: "chat.completion.chunk",
            created: 1,
            model: "local",
            choices: [{ index: 0, delta, finish_reason }],
          })}\n\n`;
        const batch = groups[index++];
        const calls = batch?.map(([name, args], i) => ({
          index: i,
          id: `group-${index - 1}-${i}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          (calls
            ? frame({ role: "assistant", tool_calls: calls }, null) +
              frame({}, "tool_calls")
            : frame(
                { role: "assistant", content: "Fixture complete." },
                "stop",
              )) + "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(500).end();
      }
    });

    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const extension = fileURLToPath(
        new URL("./workspace-query-pi.ts", import.meta.url),
      );
      const child = spawn(
        process.execPath,
        [
          piCli,
          "--mode",
          "rpc",
          "--no-session",
          "--no-extensions",
          "--no-skills",
          "--no-context-files",
          "--no-mcp",
          "-e",
          extension,
          "--provider",
          "workspace-fixture",
          "--model",
          "local",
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
            HARMONY_PERMISSION_RULES: policy,
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
          },
        },
      );
      const closed = once(child, "close");
      const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
      const lines = createInterface({ input: child.stdout });
      try {
        child.stdin.write(
          JSON.stringify({
            type: "prompt",
            id: "fixture",
            message: "Run the query-group fixture.",
          }) + "\n",
        );
        let completed = false;
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          assert.notEqual(
            event?.type,
            "extension_ui_request",
            "A grouped query must not open a dialog.",
          );
          if (event?.type === "agent_settled") {
            completed = true;
            break;
          }
        }
        if (failure) throw failure;
        assert.ok(completed);
        assert.equal(index, groups.length + 1);
        await assert.rejects(access(join(cwd, "not-created.txt")), {
          code: "ENOENT",
        });
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  40_000,
);
