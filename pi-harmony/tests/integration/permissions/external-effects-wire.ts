import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const patch =
  "*** Begin Patch\n*** Update File: note.txt\n@@\n-before\n+after\n*** End Patch\n";
const command =
  "test ! -e /workspace/project-only.txt && cat /tmp/harmony/inputs/input-1.txt";

for (const stale of [false, true])
  test.skipIf(!piCli || process.platform !== "linux")(
    stale
      ? "Pi reports stale external Patch as a rejected write"
      : "Pi external Patch and Terminal share only the reviewed folder decision",
    async () => {
      assert.ok(piCli);
      const sandbox = await mkdtemp(join(tmpdir(), "harmony-external-pi-"));
      const home = join(sandbox, "home"),
        cwd = join(sandbox, "project"),
        external = join(sandbox, "external");
      const sessions = join(sandbox, "sessions");
      const liveTerminal = process.env.HARMONY_EXTERNAL_BWRAP_TEST === "1";
      await Promise.all([
        mkdir(home),
        mkdir(cwd),
        mkdir(external),
        mkdir(sessions),
      ]);
      await Promise.all([
        writeFile(join(external, "note.txt"), "before\n"),
        writeFile(
          join(external, "checked.txt"),
          "EXTERNAL-READ-PRIVATE-FIXTURE\n",
        ),
        writeFile(
          join(external, "input.txt"),
          "EXTERNAL-TERMINAL-PRIVATE-FIXTURE\n",
        ),
        writeFile(join(cwd, "project-only.txt"), "not mounted\n"),
      ]);
      const calls = stale
        ? [
            {
              name: "harmony_patch_external",
              args: { patchText: patch },
              expected: /stale_plan/,
            },
          ]
        : [
            {
              name: "harmony_patch_external",
              args: { patchText: patch },
              expected: /Updated .*note.txt/,
            },
            {
              name: "harmony_read_external",
              args: { path: "checked.txt" },
              expected: /EXTERNAL-READ-PRIVATE-FIXTURE/,
            },
            ...(liveTerminal
              ? [
                  {
                    name: "harmony_run_external",
                    args: { command, files: ["input.txt"] },
                    expected: /EXTERNAL-TERMINAL-PRIVATE-FIXTURE/,
                  },
                ]
              : []),
          ];
      let turn = 0,
        failure: unknown;
      const provider = createServer(async (req, res) => {
        try {
          const body = checked(
            Request,
            JSON.parse(
              Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
            ),
          );
          const names = body.tools?.map((tool) => tool.function.name) ?? [];
          for (const tool of [
            "harmony_patch_external",
            "harmony_read_external",
            "harmony_run_external",
          ])
            assert.ok(names.includes(tool), tool);
          const index = turn++;
          const previous = calls[index - 1];
          if (previous)
            assert.match(
              JSON.stringify(body.messages.at(-1)),
              previous.expected,
            );
          if (index >= 1) {
            assert.equal(
              await readFile(join(external, "note.txt"), "utf8"),
              stale ? "before\nchanged\n" : "after\n",
            );
            if (stale)
              assert.doesNotMatch(
                JSON.stringify(body.messages.at(-1)),
                /did not confirm completion/,
              );
          }
          const frame = (delta: object, reason: string | null) =>
            "data: " +
            JSON.stringify({
              id: "external",
              object: "chat.completion.chunk",
              created: 1,
              model: body.model,
              choices: [{ index: 0, delta, finish_reason: reason }],
            }) +
            "\n\n";
          const next = calls[index];
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(
            (next
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "external-" + index,
                        type: "function",
                        function: {
                          name: next.name,
                          arguments: JSON.stringify(next.args),
                        },
                      },
                    ],
                  },
                  null,
                ) + frame({}, "tool_calls")
              : frame({ role: "assistant", content: "Verified." }, "stop")) +
              "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          res.writeHead(500).end();
        }
      });
      try {
        await new Promise<void>((resolve) =>
          provider.listen(0, "127.0.0.1", resolve),
        );
        const address = provider.address();
        assert.ok(address && typeof address === "object");
        const rules = [
          { action: "external_directory", resource: external, effect: "ask" },
          { action: "read", resource: external, effect: "allow" },
          { action: "read", resource: external + "/*", effect: "allow" },
          { action: "patch.apply", resource: external, effect: "ask" },
          { action: "patch.apply", resource: external + "/*", effect: "ask" },
          { action: "terminal.exec", resource: command, effect: "ask" },
          { action: "terminal.observe", resource: "*", effect: "allow" },
        ];
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--session-dir",
            sessions,
            "-e",
            fileURLToPath(new URL("./sources-pi.ts", import.meta.url)),
            "--provider",
            "authority-fixture",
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
              HARMONY_READ_ROOT: cwd,
              HARMONY_EXTERNAL_READ_ROOT: external,
              HARMONY_EXTERNAL_DIRECTORY_PILOT: "1",
              HARMONY_EXTERNAL_PATCH_TRUSTED: "1",
              HARMONY_EXTERNAL_TERMINAL: "1",
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "fixture",
                profiles: { fixture: rules },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
        const lines = createInterface({ input: child.stdout });
        const send = (message: object) =>
          child.stdin.write(JSON.stringify(message) + "\n");
        try {
          let approved = 0,
            finished = false;
          send({
            type: "prompt",
            message: "Verify the operator-reviewed external workflow.",
          });
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "agent_settled") {
              finished = true;
              break;
            }
            if (
              event?.type !== "extension_ui_request" ||
              event.method !== "select" ||
              !event.id
            )
              continue;
            const choices = event.options ?? [];
            let choice: string | undefined;
            if (choices.includes("Next page")) choice = "Next page";
            else if (approved === 0) {
              assert.equal(
                await readFile(join(external, "note.txt"), "utf8"),
                "before\n",
              );
              if (stale) {
                choice = choices.find((x) => x === "Apply once");
                await writeFile(
                  join(external, "note.txt"),
                  "before\nchanged\n",
                );
              } else
                choice = choices.find((x) =>
                  x.startsWith("Apply once and remember this directory"),
                );
              approved++;
            } else {
              assert.ok(
                !choices.some((x) => /remember this directory/.test(x)),
                "Folder grant should already be in effect",
              );
              choice = choices.find(
                (x) =>
                  x === (approved === 1 ? "Read this file once" : "Run once"),
              );
              approved++;
            }
            assert.ok(choice, line);
            send({
              type: "extension_ui_response",
              id: event.id,
              value: choice,
            });
          }
          if (failure) throw failure;
          assert.ok(finished);
          assert.equal(approved, calls.length);
          assert.equal(turn, calls.length + 1);
          assert.equal(
            await readFile(join(external, "input.txt"), "utf8"),
            "EXTERNAL-TERMINAL-PRIVATE-FIXTURE\n",
          );
          const journal = (await readdir(sessions)).find((name) =>
            name.endsWith(".jsonl"),
          );
          assert.ok(journal);
          assert.doesNotMatch(
            await readFile(join(sessions, journal), "utf8"),
            /EXTERNAL-(READ|TERMINAL)-PRIVATE-FIXTURE/,
          );
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1500);
          try {
            await closed;
          } finally {
            clearTimeout(stop);
          }
        }
      } finally {
        provider.closeAllConnections();
        provider.close();
        await rm(sandbox, { recursive: true, force: true });
      }
    },
    30_000,
  );
