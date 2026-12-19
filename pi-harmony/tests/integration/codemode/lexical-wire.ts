import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Observation = Type.Tuple([Type.Number(), Type.Number()]);
const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reopens a lexical REPL without replaying its previous cell",
  async () => {
    assert.ok(piCli);
    const box = await mkdtemp(join(tmpdir(), "harmony-lexical-wire-"));
    const home = join(box, "home"),
      cwd = join(box, "project"),
      sessions = join(box, "sessions");
    let phase = 0;
    let reopened = false;
    let failure: unknown;
    let createdAt: number | undefined;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/primary/chat/completions");
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        assert.doesNotMatch(raw, /"seal"|harmony-codemode-lexical-v1/u);
        const request = checked(Request, JSON.parse(raw));
        const step = phase++;
        const source = reopened
          ? "[next(), createdAt];"
          : "let n = 3; const createdAt = Date.now(); const next = () => ++n; [next(), createdAt];";
        if (step === 1) {
          const result = checked(
            Observation,
            JSON.parse(
              checked(Type.String(), request.messages.at(-1)?.content),
            ),
          );
          assert.equal(result[0], reopened ? 5 : 4);
          if (reopened)
            assert.equal(
              result[1],
              createdAt,
              "The first cell must not run again.",
            );
          else createdAt = result[1];
        }
        const frame = (delta: object, finish: string | null): string =>
          "data: " +
          JSON.stringify({
            id: "lexical-fixture",
            object: "chat.completion.chunk",
            model: request.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
          (step === 0
            ? frame(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: reopened ? "again" : "new",
                      type: "function",
                      function: {
                        name: "harmony_execute",
                        arguments: JSON.stringify({
                          code: '// @options: {"repl":"lexical"}\n' + source,
                        }),
                      },
                    },
                  ],
                },
                null,
              ) + frame({}, "tool_calls")
            : frame({ role: "assistant", content: "Done." }, "stop")) +
            "data: [DONE]\n\n",
        );
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end();
      }
    });
    try {
      await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = "http://127.0.0.1:" + address.port;
      async function run(file?: string): Promise<void> {
        assert.ok(piCli);
        reopened = file !== undefined;
        phase = 0;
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
            ...(file ? ["--session", file] : []),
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
              HARMONY_CODEMODE: "1",
              HARMONY_CODEMODE_REPL: "1",
              HARMONY_READ_ROOT: cwd,
              HARMONY_ROLES_FIXTURE_ORIGIN: origin,
              HARMONY_PERMISSION_RULES:
                '{"profile":"scripts","profiles":{"scripts":[{"action":"status","resource":"*","effect":"allow"}]}}',
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 22_000);
        const lines = createInterface({ input: child.stdout });
        let settled = false;
        try {
          child.stdin.write(
            JSON.stringify({ type: "get_state", id: "opened" }) + "\n",
          );
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "response" && event.id === "opened") {
              assert.equal(phase, 0);
              child.stdin.write(
                JSON.stringify({
                  type: "prompt",
                  message: "Run the lexical REPL fixture.",
                }) + "\n",
              );
            }
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(settled);
          assert.equal(phase, 2);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      }
      await run();
      const name = (await readdir(sessions)).find((file) =>
        file.endsWith(".jsonl"),
      );
      assert.ok(name);
      const path = join(sessions, name);
      await run(path);
      const journal = await readFile(path, "utf8");
      assert.equal(
        journal
          .split("\n")
          .filter((line) =>
            line.includes('"customType":"harmony-codemode-lexical-v1"'),
          ).length,
        2,
      );
      assert.doesNotMatch(journal, /"encoded"|"seal-key"/u);
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(box, { recursive: true, force: true });
    }
  },
  60_000,
);
