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
import { JOB_MARK } from "../../../src/codemode/jobs/recovery.ts";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Wire = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
});
const DurableReceipt = Type.Object({
  id: Type.String(),
  state: Type.Literal("running"),
  journaled: Type.Literal(true),
});
const Recovery = Type.Object({
  id: Type.String(),
  state: Type.Literal("interrupted"),
  recovered: Type.Literal(true),
  result_available: Type.Literal(false),
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reopens a crashed background job as interrupted without replay or output",
  async () => {
    assert.ok(piCli);
    const sandbox = await mkdtemp(join(tmpdir(), "harmony-code-recovery-"));
    const cwd = join(sandbox, "project");
    const home = join(sandbox, "home");
    const sessions = join(sandbox, "sessions");
    let round: "start" | "recover" = "start";
    let step = 0;
    let id: string | undefined;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/primary/chat/completions");
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const wire = checked(Wire, JSON.parse(raw));
        const current = step++;
        let call: { name: string; args: object } | undefined;
        if (current === 0) {
          if (round === "start")
            call = {
              name: "harmony_execute",
              args: {
                code: '// @options: {"background":true,"timeout_ms":5000}\nlet i=0;while(true){i++;}',
              },
            };
          else {
            assert.ok(id);
            call = { name: "harmony_code_job", args: { id } };
          }
        } else if (round === "recover") {
          assert.equal(
            current,
            1,
            "Reopening must not run or schedule another script.",
          );
          const status = checked(
            Recovery,
            JSON.parse(checked(Type.String(), wire.messages.at(-1)?.content)),
          );
          assert.equal(status.id, id);
        }
        const frame = (delta: object, finish: string | null): string =>
          "data: " +
          JSON.stringify({
            id: "recovery-fixture",
            object: "chat.completion.chunk",
            model: wire.model,
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n";
        res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
          (call
            ? frame(
                {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: round + "-call",
                      type: "function",
                      function: {
                        name: call.name,
                        arguments: JSON.stringify(call.args),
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
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = "http://127.0.0.1:" + address.port;
      async function launch(session?: string): Promise<void> {
        assert.ok(piCli);
        round = session ? "recover" : "start";
        step = 0;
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
            ...(session ? ["--session", session] : []),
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
              HARMONY_READ_ROOT: cwd,
              HARMONY_ROLES_FIXTURE_ORIGIN: origin,
              HARMONY_PERMISSION_RULES:
                '{"profile":"scripts","profiles":{"scripts":[{"action":"status","resource":"*","effect":"allow"}]}}',
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 20_000);
        const lines = createInterface({ input: child.stdout });
        let reached = false;
        try {
          child.stdin.write(
            JSON.stringify({ type: "get_state", id: "opened" }) + "\n",
          );
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "response" && event.id === "opened") {
              assert.equal(step, 0, "Reopening must not contact the provider.");
              child.stdin.write(
                JSON.stringify({
                  type: "prompt",
                  message: "Run the recovery fixture.",
                }) + "\n",
              );
            }
            if (!session) {
              const receipt =
                /\{"id":"[0-9a-f-]+","state":"running","journaled":true\}/u.exec(
                  line,
                )?.[0];
              if (receipt) {
                id = checked(DurableReceipt, JSON.parse(receipt)).id;
                child.kill("SIGKILL");
                reached = true;
                break;
              }
            } else if (event?.type === "agent_settled") {
              reached = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(
            reached,
            session ? "No recovery result." : "No durable background receipt.",
          );
          if (session) assert.equal(step, 2);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
      }
      await launch();
      const file = (await readdir(sessions)).find((name) =>
        name.endsWith(".jsonl"),
      );
      assert.ok(file && id);
      const primary = join(sessions, file);
      const before = await readFile(primary, "utf8");
      const markers = before
        .split("\n")
        .filter((line) => line.includes('"customType":"' + JOB_MARK + '"'));
      assert.equal(markers.length, 1);
      assert.match(markers[0] ?? "", /"state":"running"/u);
      assert.doesNotMatch(markers[0] ?? "", /while|timeout|credential/u);
      await launch(primary);
      const after = await readFile(primary, "utf8");
      assert.equal(
        after
          .split("\n")
          .filter((line) => line.includes('"customType":"' + JOB_MARK + '"'))
          .length,
        1,
      );
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  50_000,
);
