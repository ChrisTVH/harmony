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
  messages: Type.Array(
    Type.Object({ role: Type.String(), content: Type.Unknown() }),
  ),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const report = "PRIVATE_SECONDARY_REPORT";
const evidence = "LOCAL_SNAPSHOT_TEXT";
const task = "Summarize the harmless fixture.";
const definition =
  "---\nrole: secondary\nname: Fixture reader\ndescription: Summarize selected text.\nmax_steps: 2\nmodel: roles-worker/precise\n---\nRead only the approved evidence.";

for (const variant of [
  "disabled",
  "denied",
  "file-denied",
  "cancel",
  "agent",
  "separated",
  "model",
  "revoked",
  "unexpected-tool",
  "mismatched-model",
  "missing-model",
  "switch-model",
  "inherited-model",
  "unroutable-model",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    "Pi mediates Code Mode delegation: " + variant,
    async () => {
      assert.ok(piCli);
      const box = await mkdtemp(join(tmpdir(), "harmony-code-delegate-"));
      const cwd = join(box, "project"),
        home = join(box, "home"),
        sessions = join(box, "sessions");
      const agents = join(home, ".pi", "harmony", "agents");
      const agentFile = join(agents, "reader.md");
      const kind =
        variant === "agent" ||
        variant === "separated" ||
        variant === "file-denied"
          ? "agent"
          : "model";
      const inherited = variant === "inherited-model";
      const unroutable = variant === "unroutable-model";
      const agentDefinition =
        inherited || unroutable
          ? definition.replace("model: roles-worker/precise\n", "")
          : definition;
      const delivered =
        variant === "agent" ||
        variant === "separated" ||
        variant === "model" ||
        inherited;
      const skipped =
        variant === "disabled" ||
        variant === "denied" ||
        variant === "file-denied" ||
        unroutable;
      const code =
        "// @options: " +
        JSON.stringify({
          delegate: {
            kind,
            agent: "reader",
            task,
            ...(kind === "agent" ? { files: ["note.txt"] } : {}),
          },
        }) +
        "\n;";
      let failure: unknown;
      let primaryCalls = 0,
        workerCalls = 0,
        approvals = 0;
      let sawSnapshot = false;
      let switchModel: (() => void) | undefined;
      const clientClosed = Promise.withResolvers<boolean>();
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const wire = checked(Wire, JSON.parse(raw));
          if (req.headers.authorization === "Bearer dedicated-test-token") {
            assert.equal(
              req.url,
              inherited
                ? "/primary/chat/completions"
                : "/worker/chat/completions",
            );
            assert.equal(wire.model, inherited ? "native" : "precise");
            const turn = workerCalls++;
            assert.equal(approvals, 1);
            assert.equal(
              req.headers.authorization,
              "Bearer dedicated-test-token",
            );
            assert.doesNotMatch(
              raw,
              /primary-history-probe|dedicated-test-token|fixture-primary-key/u,
            );
            if (kind === "model") {
              assert.equal(turn, 0);
              assert.equal(wire.tools, undefined);
              assert.deepEqual(wire.messages, [
                { role: "user", content: task },
              ]);
            } else if (turn === 0) {
              assert.deepEqual(
                wire.tools?.map((tool) => tool.function.name),
                ["read_snapshot"],
              );
              assert.doesNotMatch(raw, new RegExp(evidence, "u"));
            } else {
              assert.equal(turn, 1);
              assert.equal(wire.tools, undefined);
              assert.match(raw, new RegExp(evidence, "u"));
            }
            if (variant === "revoked")
              await writeFile(
                agentFile,
                definition + "\nPolicy revision changed.",
              );
            const choice =
              (kind === "agent" && turn === 0) || variant === "unexpected-tool"
                ? {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-read",
                          type: "function",
                          function: {
                            name: "read_snapshot",
                            arguments: '{"index":1}',
                          },
                        },
                      ],
                    },
                  }
                : {
                    finish_reason: "stop",
                    message: { role: "assistant", content: report },
                  };
            const output = JSON.stringify({
              ...(variant === "missing-model"
                ? {}
                : {
                    model:
                      variant === "mismatched-model"
                        ? "another-fixture-model"
                        : wire.model,
                  }),
              choices: [choice],
            });
            if (variant === "switch-model") {
              assert.ok(switchModel);
              const timer = setTimeout(
                () => res.writeHead(200).end(output),
                5_000,
              );
              res.once("close", () => {
                clearTimeout(timer);
                clientClosed.resolve(!res.writableEnded);
              });
              switchModel();
            } else
              res
                .writeHead(200, { "Content-Type": "application/json" })
                .end(output);
            return;
          }
          assert.equal(req.url, "/primary/chat/completions");
          assert.doesNotMatch(raw, new RegExp(evidence, "u"));
          const turn = primaryCalls++;
          if (turn === 0)
            assert.ok(
              wire.tools?.some(
                (tool) => tool.function.name === "harmony_execute",
              ),
            );
          if (delivered && turn === 1)
            assert.match(
              checked(Type.String(), wire.messages.at(-1)?.content),
              new RegExp(report, "u"),
            );
          else assert.doesNotMatch(raw, new RegExp(report, "u"));
          const frame = (delta: object, finish_reason: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "code-secondary",
              object: "chat.completion.chunk",
              model: wire.model,
              created: 1,
              choices: [{ index: 0, delta, finish_reason }],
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
                        id: "reviewed-secondary",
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
        await Promise.all([
          mkdir(cwd),
          mkdir(agents, { recursive: true }),
          mkdir(sessions),
        ]);
        await writeFile(agentFile, agentDefinition);
        await writeFile(join(cwd, "note.txt"), evidence);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const origin = "http://127.0.0.1:" + address.port;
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
              HARMONY_CODEMODE: "1",
              HARMONY_CODEMODE_DELEGATE: variant === "disabled" ? "0" : "1",
              HARMONY_READ_ROOT: cwd,
              HARMONY_ROLES_FIXTURE_ORIGIN: origin,
              HARMONY_SECONDARY_ENABLED: "1",
              HARMONY_SECONDARY_ENDPOINT:
                origin +
                (inherited ? "/primary" : "/worker") +
                "/chat/completions",
              ...(inherited ? {} : { HARMONY_SECONDARY_MODEL: "precise" }),
              HARMONY_SECONDARY_TOKEN: "dedicated-test-token",
              HARMONY_SECONDARY_PROFILES: JSON.stringify([
                { id: "reader", files: ["note.txt"], question: true },
              ]),
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "scripts",
                ...(variant === "separated"
                  ? { secondary_baseline: "project" }
                  : {}),
                profiles: {
                  project: [
                    { action: "read", effect: "allow", resource: "note.txt" },
                  ],
                  scripts: [
                    {
                      action: "delegate",
                      effect: "allow",
                      resource: variant === "denied" ? "another" : "reader",
                    },
                    ...(kind === "agent"
                      ? [
                          {
                            action: "read",
                            effect: variant === "separated" ? "deny" : "allow",
                            resource:
                              variant === "file-denied"
                                ? "different.txt"
                                : "note.txt",
                          },
                        ]
                      : []),
                    ...(skipped
                      ? [
                          {
                            action: "status",
                            effect: "allow",
                            resource: "backend",
                          },
                        ]
                      : []),
                  ],
                },
              }),
            },
          },
        );
        const exited = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 24_000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object): void => {
          child.stdin.write(JSON.stringify(value) + "\n");
        };
        let settled = 0,
          pages = 0;
        let switched = false;
        let sawThinking = false;
        switchModel = () =>
          send({
            type: "set_model",
            provider: "roles-primary",
            modelId: "tuned",
            id: "switch",
          });
        try {
          send({ type: "prompt", message: "primary-history-probe" });
          for await (const line of lines) {
            assert.doesNotMatch(
              line,
              new RegExp(report + "|dedicated-test-token", "u"),
            );
            const event = parseRpcEvent(line);
            if (event?.type === "response" && event.id === "switch") {
              const result = checked(
                Type.Object({ success: Type.Literal(true) }),
                JSON.parse(line),
              );
              switched = result.success;
              if (settled) break;
            }
            if (
              event?.type === "extension_ui_request" &&
              event.options &&
              event.id
            ) {
              pages++;
              assert.equal(workerCalls, 0);
              sawSnapshot ||= line.includes(evidence);
              sawThinking ||=
                line.includes("Thinking:") &&
                line.includes("off") &&
                line.includes("(inherited)");
              const choice =
                variant === "cancel" ? "Cancel" : event.options.at(-1);
              assert.ok(choice);
              if (choice === "Send this approved task") approvals++;
              send({
                type: "extension_ui_response",
                id: event.id,
                value: choice,
              });
            }
            if (event?.type === "agent_settled") {
              settled++;
              if (delivered && settled === 1)
                send({
                  type: "prompt",
                  message: "Continue without delegating.",
                });
              else if (variant !== "switch-model" || switched) break;
            }
          }
          if (failure) throw failure;
          assert.equal(settled, delivered ? 2 : 1);
          assert.equal(pages > 0, !skipped);
          if (variant !== "cancel") assert.equal(sawThinking, !skipped);
          assert.equal(
            sawSnapshot,
            variant === "agent" || variant === "separated",
          );
          assert.equal(
            workerCalls,
            variant === "agent" || variant === "separated"
              ? 2
              : [
                    "model",
                    "revoked",
                    "unexpected-tool",
                    "mismatched-model",
                    "missing-model",
                    "switch-model",
                    "inherited-model",
                  ].includes(variant)
                ? 1
                : 0,
          );
          if (variant === "cancel") assert.equal(primaryCalls, 1);
          if (variant === "switch-model")
            assert.ok(switched && (await clientClosed.promise));
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await exited;
          clearTimeout(stop);
        }
        for (const file of (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        )) {
          const journal = await readFile(join(sessions, file), "utf8");
          assert.doesNotMatch(
            journal,
            new RegExp(report + "|" + evidence + "|dedicated-test-token", "u"),
          );
        }
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(box, { recursive: true, force: true });
      }
    },
    35_000,
  );
}
