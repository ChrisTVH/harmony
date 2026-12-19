import { strictPreferences } from "../../fixtures/preferences.ts";
import assert from "node:assert/strict";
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
import { test } from "bun:test";
import { Type } from "typebox";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Wire = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
});
const secret = "PRIVATE_SESSION_OUTPUT_FIXTURE";
const command = "test ! -e not-selected.txt && cat approved.txt; exit 7";

for (const variant of [
  "disabled",
  "trusted",
  "denied",
  "cancel",
  "withheld",
  "timeout",
  "run",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi mediates one isolated Code Mode terminal command: ${variant}`,
    async () => {
      assert.ok(piCli);
      const box = await mkdtemp(join(tmpdir(), "harmony-code-terminal-"));
      const cwd = join(box, "project"),
        home = join(box, "home"),
        sessions = join(box, "sessions");
      const fixture =
        variant === "timeout"
          ? "sleep 20"
          : variant === "withheld"
            ? "sleep 1.2; " + command
            : command;
      const code =
        "// @options: " + JSON.stringify({ terminal: fixture }) + "\n;";
      const approval =
        variant === "cancel" ||
        variant === "withheld" ||
        variant === "timeout" ||
        variant === "run";
      let phase = 0;
      let failure: unknown;
      let reported = false;
      let acceptedAt = 0;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const wire = checked(Wire, JSON.parse(raw));
          const turn = phase++;
          if (variant !== "run" || turn !== 1)
            assert.doesNotMatch(raw, new RegExp(secret, "u"));
          if (
            turn === 1 &&
            (variant === "run" ||
              variant === "timeout" ||
              variant === "withheld")
          ) {
            const output = checked(
              Type.String(),
              wire.messages.at(-1)?.content,
            );
            if (variant === "run") {
              assert.match(output, new RegExp(secret, "u"));
              assert.match(output, /"state":"exited","exit_code":7/u);
            } else if (variant === "timeout")
              assert.match(output, /"state":"timed_out"/u);
            else {
              assert.match(output, /output was not authorized/u);
              assert.ok(
                acceptedAt > 0 && performance.now() - acceptedAt >= 1_100,
              );
            }
            reported = true;
          }
          const frame = (delta: object, finish: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "terminal-fixture",
              object: "chat.completion.chunk",
              model: wire.model,
              created: 1,
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            (turn === 0
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "reviewed-command",
                        type: "function",
                        function: {
                          name: "harmony_execute",
                          arguments: JSON.stringify({ code }),
                        },
                      },
                    ],
                  },
                  null,
                ) + frame({}, "tool_calls")
              : frame({ role: "assistant", content: "Done." }, null) +
                frame({}, "stop")) + "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          res.writeHead(400).end();
        }
      });
      try {
        await Promise.all([mkdir(cwd), mkdir(home), mkdir(sessions)]);
        await strictPreferences(home);
        await writeFile(join(cwd, "approved.txt"), secret);
        await writeFile(join(cwd, "not-selected.txt"), "not exposed");
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        assert.ok(address && typeof address === "object");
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
            "--session-dir",
            sessions,
            "-e",
            fileURLToPath(new URL("../agents/roles-pi.ts", import.meta.url)),
            "--provider",
            "roles-primary",
            "--model",
            "native",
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
              HARMONY_CODEMODE: "1",
              HARMONY_CODEMODE_TERMINAL: variant === "disabled" ? "0" : "1",
              ...(variant === "trusted"
                ? { HARMONY_TERMINAL_TRUSTED: "1" }
                : { HARMONY_TERMINAL_MODE: "isolated" }),
              HARMONY_TERMINAL_ROOT: cwd,
              HARMONY_TERMINAL_FILES: '["approved.txt"]',
              HARMONY_ROLES_FIXTURE_ORIGIN: "http://127.0.0.1:" + address.port,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "scripts",
                ...(variant === "denied"
                  ? {
                      hard_deny: [
                        {
                          action: "terminal.exec",
                          effect: "deny",
                          resource: fixture,
                        },
                      ],
                    }
                  : {}),
                profiles: {
                  scripts: [
                    { action: "terminal.exec", effect: "allow", resource: "*" },
                    {
                      action: "terminal.observe",
                      effect: variant === "withheld" ? "deny" : "allow",
                      resource: "*",
                    },
                    { action: "read", effect: "allow", resource: "*" },
                  ],
                },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 23_000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object): void => {
          child.stdin.write(JSON.stringify(value) + "\n");
        };
        let pages = 0;
        let settled = 0;
        try {
          send({ type: "prompt", message: "Review one terminal command." });
          for await (const line of lines) {
            assert.doesNotMatch(line, new RegExp(secret, "u"));
            const event = parseRpcEvent(line);
            if (
              event?.type === "extension_ui_request" &&
              event.method !== "notify"
            ) {
              pages++;
              assert.ok(event.options && event.id);
              const value =
                variant === "cancel" ? "Cancel" : event.options.at(-1);
              assert.ok(value);
              if (value === "Run exactly this command")
                acceptedAt = performance.now();
              send({ type: "extension_ui_response", id: event.id, value });
            }
            if (event?.type === "agent_settled") {
              settled++;
              if (variant === "run" && settled === 1)
                send({
                  type: "prompt",
                  message: "Continue without another command.",
                });
              else break;
            }
          }
          if (failure) throw failure;
          assert.equal(settled, variant === "run" ? 2 : 1);
          assert.equal(pages > 0, approval);
          assert.equal(
            reported,
            variant === "run" ||
              variant === "timeout" ||
              variant === "withheld",
          );
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        for (const session of (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        )) {
          const journal = await readFile(join(sessions, session), "utf8");
          assert.doesNotMatch(journal, new RegExp(secret, "u"));
          if (variant === "run" || variant === "timeout")
            assert.match(
              journal,
              /Code Mode terminal output was not retained/u,
            );
        }
        assert.equal(await readFile(join(cwd, "approved.txt"), "utf8"), secret);
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(box, { recursive: true, force: true });
      }
    },
    28_000,
  );
}
