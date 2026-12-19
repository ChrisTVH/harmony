import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
  temperature: Type.Optional(Type.Number()),
  top_p: Type.Optional(Type.Number()),
  reasoning_effort: Type.Optional(Type.String()),
});
const Status = Type.Object({ job_id: Type.String(), status: Type.String() });
const Catalogue = Type.Object({
  agents: Type.Array(
    Type.Object({ id: Type.String(), description: Type.String() }),
  ),
});
const NativeState = Type.Object({
  data: Type.Object({ model: Type.Object({ id: Type.String() }) }),
});
const objective = "PRIVATE-ROLES-GOAL";
const criterion = "PRIVATE-ROLES-CRITERION";
const privateGoal = /PRIVATE-ROLES-GOAL|PRIVATE-ROLES-CRITERION/u;
const operatorAnswer = "PRIVATE-WORKER-ANSWER";
const sealedText = "SEALED-ROLES-SNAPSHOT";
const deniedText = "DENIED-ROLES-SNAPSHOT";
const answer = "WORKER-FINDING-ONLY";
const defaultAnswer = "DEFAULT-FINDING-ONLY";

function reply(
  res: ServerResponse,
  model: string,
  id: number,
  next?: object,
): void {
  const frame = (delta: object, finish_reason: string | null): string =>
    "data: " +
    JSON.stringify({
      id: "roles-fixture",
      object: "chat.completion.chunk",
      model,
      created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) +
    "\n\n";
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(
    (next
      ? frame(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "roles-" + id,
                type: "function",
                function: {
                  name: "harmony_delegate",
                  arguments: JSON.stringify(next),
                },
              },
            ],
          },
          null,
        ) + frame({}, "tool_calls")
      : frame(
          { role: "assistant", content: "Synthetic run verified." },
          "stop",
        )) + "data: [DONE]\n\n",
  );
}

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi verifies both agent roles together across approval, recovery and a reopened session",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-agent-roles-"));
    const home = join(dir, "home");
    const agents = join(home, ".pi", "harmony", "agents");
    const cwd = join(dir, "project");
    const sessions = join(dir, "sessions");
    let primaryStep = 0;
    let workerStep = 0;
    let approvals = 0;
    let sawWorkerReview = false;
    let sawSearchReview = false;
    let reviewedLiveRead = false;
    let workerJob = "";
    let lastWorkerJob = "";
    let outstandingJob = "";
    let failure: unknown;
    const coordinator = (settings = ""): string =>
      "---\nrole: primary\nname: Coordinator\ndescription: Run the combined fixture.\npermission_profile: coordinator\n" +
      settings +
      "---\nPRIMARY-ROLE-FIXTURE";
    const worker =
      "---\nrole: secondary\nname: Worker\ndescription: Analyze the released fixture.\n" +
      'deny: [{"action":"read","resource":"private.txt"}]\n' +
      "model: roles-worker/precise\ntemperature: 0.35\ntop_p: 0.65\nmax_steps: 2\n---\nWORKER-ROLE-FIXTURE";
    const provider = createServer(async (req, res) => {
      try {
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const body = checked(Request, JSON.parse(raw));
        assert.doesNotMatch(raw, privateGoal);
        assert.doesNotMatch(
          raw,
          /fixture-primary-key|fixture-registry-only-key|fixture-dedicated-worker-key|DENIED-ROLES-SNAPSHOT/u,
        );
        const tools = body.tools?.map((tool) => tool.function.name) ?? [];
        const previous = body.messages.at(-1)?.content;
        if (req.url === "/worker/chat/completions") {
          const step = workerStep++;
          assert.ok(step < 8);
          assert.equal(
            req.headers.authorization,
            "Bearer fixture-dedicated-worker-key",
          );
          assert.match(raw, /SHARED-ROLES-FIXTURE/u);
          assert.match(raw, /the finding or result the primary needs/u);
          assert.doesNotMatch(
            raw,
            /Keep replies short|Shared Agent Instructions/u,
          );
          assert.doesNotMatch(
            raw,
            /PRIMARY-ROLE-FIXTURE|PRIMARY-USER-FIXTURE/u,
          );
          if (step < 4) assert.doesNotMatch(raw, /SEALED-ROLES-SNAPSHOT/u);
          if (step < 2) {
            assert.equal(approvals, 1);
            assert.ok(sawWorkerReview);
            assert.equal(body.model, "precise");
            assert.equal(body.temperature, 0.35);
            assert.equal(body.top_p, 0.65);
            assert.match(raw, /WORKER-ROLE-FIXTURE/u);
          } else {
            assert.equal(approvals, 2);
            assert.equal(body.model, "tuned");
            assert.equal(body.temperature, undefined);
            assert.equal(body.top_p, undefined);
            assert.equal(body.reasoning_effort, undefined);
            assert.match(raw, /DEFAULT-ROLE-FIXTURE/u);
            assert.doesNotMatch(
              raw,
              /PRIVATE-WORKER-ANSWER|WORKER-FINDING-ONLY/u,
            );
          }
          if (step === 0) {
            assert.deepEqual(tools, [
              "scratch_files",
              "ask_operator",
              "read_snapshot",
            ]);
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-question",
                          type: "function",
                          function: {
                            name: "ask_operator",
                            arguments: JSON.stringify({
                              question: "Which fixture should I compare?",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          } else if (step === 2 || step === 3) {
            assert.deepEqual(tools, [
              "harmony_find",
              "harmony_grep",
              "harmony_ls",
              "harmony_check_patch_syntax",
              "harmony_read",
              "scratch_files",
            ]);
            if (step === 2)
              assert.equal(
                previous,
                "Read the live fixture without a snapshot.",
              );
            else
              assert.deepEqual(JSON.parse(checked(Type.String(), previous)), {
                status: "not_permitted",
              });
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-read-" + step,
                          type: "function",
                          function: {
                            name: "harmony_read",
                            arguments: JSON.stringify({
                              path: step === 2 ? "private.txt" : "note.txt",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          } else if (step === 4) {
            assert.ok(reviewedLiveRead);
            assert.deepEqual(JSON.parse(checked(Type.String(), previous)), {
              kind: "untrusted_file_data",
              path: "note.txt",
              text: sealedText,
            });
            assert.ok(tools.includes("harmony_check_patch_syntax"));
            const patchText =
              "*** Begin Patch\n*** Add File: not-applied.txt\n+Fixture only\n*** End Patch";
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-patch-syntax",
                          type: "function",
                          function: {
                            name: "harmony_check_patch_syntax",
                            arguments: JSON.stringify({ patchText }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          } else if (step === 5) {
            assert.deepEqual(JSON.parse(checked(Type.String(), previous)), {
              status: "valid",
              operations: [{ kind: "add", path: "not-applied.txt", line: 2 }],
            });
            assert.ok(tools.includes("harmony_ls"));
            assert.ok(
              tools.includes("harmony_find") && tools.includes("harmony_grep"),
            );
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-scoped-find",
                          type: "function",
                          function: {
                            name: "harmony_find",
                            arguments: JSON.stringify({
                              path: "search-root",
                              pattern: "*.txt",
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          } else if (step === 6) {
            assert.deepEqual(JSON.parse(checked(Type.String(), previous)), {
              paths: ["search-root/nested/visible.txt"],
              truncated: false,
            });
            assert.doesNotMatch(
              raw,
              /VISIBLE-GREP-CONTENT|EXCLUDED-GREP-CONTENT/u,
            );
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "fixture-scoped-grep",
                          type: "function",
                          function: {
                            name: "harmony_grep",
                            arguments: JSON.stringify({
                              path: "search-root",
                              pattern: "GREP-CONTENT",
                              literal: true,
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
            );
          } else {
            if (step === 1) {
              assert.deepEqual(tools, []);
              assert.match(raw, /PRIVATE-WORKER-ANSWER/u);
            } else {
              assert.doesNotMatch(
                raw,
                /hidden-name.txt|skipped_non_utf8|EXCLUDED-GREP-CONTENT|ignored.txt|denied.txt|z-wide.log/u,
              );
              assert.deepEqual(JSON.parse(checked(Type.String(), previous)), {
                matches: [
                  {
                    path: "search-root/nested/visible.txt",
                    line: 1,
                    match: {
                      text: "VISIBLE-GREP-CONTENT",
                      line_truncated: false,
                    },
                    before: [],
                    after: [],
                  },
                ],
                truncated: true,
                truncation_reason: "response_bytes",
              });
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      role: "assistant",
                      content: step === 1 ? answer : defaultAnswer,
                    },
                  },
                ],
              }),
            );
          }
          return;
        }
        assert.equal(req.url, "/primary/chat/completions");
        assert.equal(req.headers.authorization, "Bearer fixture-primary-key");
        assert.match(raw, /PRIMARY-ROLE-FIXTURE/u);
        assert.doesNotMatch(
          raw,
          /WORKER-ROLE-FIXTURE|DEFAULT-ROLE-FIXTURE|PRIVATE-WORKER-ANSWER|SEALED-ROLES-SNAPSHOT/u,
        );
        const step = primaryStep++;
        assert.ok(step < 12, "A different agent must not resume this history.");
        if (step < 10) {
          assert.equal(body.model, "tuned");
          assert.equal(body.temperature, 0);
          assert.equal(body.top_p, 0.8);
          if (step < 9) assert.ok(tools.includes("harmony_delegate"));
        } else {
          assert.equal(body.model, "native");
          assert.equal(body.temperature, undefined);
          assert.equal(body.top_p, undefined);
          assert.doesNotMatch(raw, /WORKER-FINDING-ONLY|DEFAULT-FINDING-ONLY/u);
        }
        assert.equal(body.reasoning_effort, undefined);
        let next: object | undefined;
        switch (step) {
          case 0:
            next = { action: "catalog" };
            break;
          case 1: {
            const list = checked(
              Catalogue,
              JSON.parse(checked(Type.String(), previous)),
            );
            assert.deepEqual(list.agents.map((a) => a.id).sort(), [
              "default-worker",
              "worker",
            ]);
            assert.equal(
              list.agents.find((a) => a.id === "default-worker")?.description,
              "Use the active primary model.",
            );
            next = {
              action: "start",
              agent: "worker",
              task: "Test the Markdown denial",
              files: ["private.txt"],
            };
            break;
          }
          case 2:
            assert.match(
              checked(Type.String(), previous),
              /secondary operation refused/,
            );
            assert.equal(approvals, 0);
            assert.equal(workerStep, 0);
            next = {
              action: "start",
              agent: "worker",
              task: "Compare an approved synthetic fixture",
              files: ["note.txt"],
            };
            break;
          case 3:
            workerJob = checked(
              Status,
              JSON.parse(checked(Type.String(), previous)),
            ).job_id;
            assert.equal(workerStep, 0);
            next = { action: "wait", job_id: workerJob };
            break;
          case 4:
            assert.equal(
              checked(Status, JSON.parse(checked(Type.String(), previous)))
                .status,
              "awaiting_operator",
            );
            assert.equal(workerStep, 1);
            next = { action: "resume", job_id: workerJob };
            break;
          case 5:
            assert.equal(
              checked(Status, JSON.parse(checked(Type.String(), previous)))
                .status,
              "ready",
            );
            assert.equal(workerStep, 1);
            next = { action: "wait", job_id: workerJob };
            break;
          case 6:
            assert.match(
              checked(Type.String(), previous),
              /WORKER-FINDING-ONLY/u,
            );
            next = {
              action: "start",
              agent: "default-worker",
              prompt: "Read the live fixture without a snapshot.",
              ephemeral: true,
            };
            break;
          case 7:
            lastWorkerJob = checked(
              Status,
              JSON.parse(checked(Type.String(), previous)),
            ).job_id;
            next = { action: "wait", job_id: lastWorkerJob };
            break;
          case 8:
            assert.match(
              checked(Type.String(), previous),
              /DEFAULT-FINDING-ONLY/u,
            );
            next = {
              action: "start",
              agent: "default-worker",
              task: "Leave one approved job pending without dispatch",
            };
            break;
          case 9: {
            assert.deepEqual(tools, []);
            assert.match(raw, /harmony_final_step/u);
            const pending = checked(
              Status,
              JSON.parse(checked(Type.String(), previous)),
            );
            assert.equal(pending.status, "ready");
            outstandingJob = pending.job_id;
            assert.notEqual(outstandingJob, lastWorkerJob);
            assert.equal(workerStep, 8);
            break;
          }
          case 10:
            assert.ok(outstandingJob);
            next = { action: "wait", job_id: outstandingJob };
            break;
          case 11:
            assert.match(
              checked(Type.String(), previous),
              /secondary operation refused/,
            );
            assert.equal(workerStep, 8);
            break;
        }
        reply(res, body.model, step, next);
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end();
      }
    });

    try {
      await Promise.all([
        mkdir(agents, { recursive: true }),
        mkdir(join(cwd, "docs"), { recursive: true }),
        mkdir(join(cwd, "search-root", "nested"), { recursive: true }),
        mkdir(sessions),
      ]);
      await Promise.all([
        writeFile(
          join(agents, "coordinator.md"),
          coordinator(
            "model: roles-primary/tuned\ntemperature: 0\ntop_p: 0.8\nmax_steps: 10\n",
          ),
        ),
        writeFile(
          join(agents, "other.md"),
          coordinator().replace("PRIMARY-ROLE-FIXTURE", "UNAPPROVED-PRIMARY"),
        ),
        writeFile(join(agents, "worker.md"), worker),
        writeFile(
          join(agents, "default-worker.md"),
          '---\nrole: secondary\nname: Default fixture\ndescription: Use the active primary model.\ndeny: [{"action":"discover","resource":"docs/hidden-name.txt"},{"action":"read","resource":"search-root/nested/denied.txt"}]\n---\nDEFAULT-ROLE-FIXTURE',
        ),
        writeFile(
          join(agents, "blocked.md"),
          worker.replace("WORKER-ROLE-FIXTURE", "BLOCKED-ROLE-FIXTURE"),
        ),
        writeFile(join(agents, "..", "AGENTS.md"), "SHARED-ROLES-FIXTURE"),
        writeFile(join(cwd, "note.txt"), sealedText),
        writeFile(
          join(cwd, "docs", "public-name.txt"),
          "Never send contents during listing",
        ),
        writeFile(
          join(cwd, "docs", "hidden-name.txt"),
          "Never disclose this name",
        ),
        writeFile(join(cwd, "private.txt"), deniedText),
        writeFile(join(cwd, "search-root", ".gitignore"), "ignored.txt\n"),
        writeFile(
          join(cwd, "search-root", "nested", "visible.txt"),
          "VISIBLE-GREP-CONTENT",
        ),
        writeFile(
          join(cwd, "search-root", "nested", "ignored.txt"),
          "EXCLUDED-GREP-CONTENT",
        ),
        writeFile(
          join(cwd, "search-root", "nested", "denied.txt"),
          "EXCLUDED-GREP-CONTENT",
        ),
        writeFile(
          join(cwd, "search-root", "nested", "z-wide.log"),
          "GREP-CONTENT " + "\u0007".repeat(1024),
        ),
      ]);
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address !== "string");
      const origin = "http://127.0.0.1:" + address.port;

      async function launch(agent: string, session?: string): Promise<void> {
        assert.ok(piCli);
        const sessionArgs = session
          ? ["--session", session]
          : [
              "--session-dir",
              sessions,
              "--provider",
              "roles-primary",
              "--model",
              "native",
              "--thinking",
              "off",
            ];
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            ...sessionArgs,
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "-e",
            fileURLToPath(new URL("./roles-pi.ts", import.meta.url)),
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
              HARMONY_PRIMARY_AGENT: agent,
              HARMONY_ROLES_FIXTURE_ORIGIN: origin,
              HARMONY_SECONDARY_ENABLED: "1",
              HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
              HARMONY_SECONDARY_MODEL: "launcher-default",
              HARMONY_SECONDARY_TOKEN: "fixture-dedicated-worker-key",
              HARMONY_SECONDARY_PROFILES: JSON.stringify([
                {
                  id: "worker",
                  files: ["note.txt", "private.txt"],
                  question: true,
                },
                {
                  id: "default-worker",
                  files: ["note.txt"],
                  question: false,
                  live_read: true,
                  list_directories: ["docs"],
                  search_directories: ["search-root"],
                },
                { id: "blocked", files: [], question: false },
              ]),
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "coordinator",
                secondary_baseline: "project-base",
                profiles: {
                  coordinator: [
                    { action: "delegate", resource: "worker", effect: "ask" },
                    {
                      action: "delegate",
                      resource: "default-worker",
                      effect: "ask",
                    },
                    { action: "delegate", resource: "blocked", effect: "deny" },
                    { action: "read", resource: "*", effect: "allow" },
                    { action: "read", resource: "note.txt", effect: "deny" },
                    {
                      action: "read",
                      resource: "search-root/nested/visible.txt",
                      effect: "deny",
                    },
                    { action: "discover", resource: "*", effect: "allow" },
                    {
                      action: "patch.syntax",
                      resource: "patch",
                      effect: "allow",
                    },
                    { action: "question", resource: "operator", effect: "ask" },
                  ],
                  "project-base": [
                    { action: "read", resource: "*", effect: "allow" },
                    { action: "discover", resource: "*", effect: "allow" },
                    {
                      action: "patch.syntax",
                      resource: "patch",
                      effect: "allow",
                    },
                    {
                      action: "question",
                      resource: "operator",
                      effect: "allow",
                    },
                  ],
                },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 22_000);
        const lines = createInterface({ input: child.stdout });
        const send = (event: object): void => {
          child.stdin.write(JSON.stringify(event) + "\n");
        };
        const privateInputs = [objective, criterion, ""];
        let recordedGoal = false;
        let refusal = false;
        let done = false;
        const prompt = (): void =>
          send({ type: "prompt", id: "run", message: "PRIMARY-USER-FIXTURE" });
        try {
          if (session) prompt();
          else send({ type: "prompt", id: "goal", message: "/goal new" });
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (!event) continue;
            if (event.type === "extension_ui_request" && event.id) {
              if (event.method === "notify") {
                recordedGoal ||= line.includes("Created and attached goal");
                refusal ||= line.includes("could not use this primary agent");
              } else if (event.method === "input") {
                const value = recordedGoal
                  ? operatorAnswer
                  : privateInputs.shift();
                assert.notEqual(value, undefined);
                send({ type: "extension_ui_response", id: event.id, value });
              } else if (event.method === "select") {
                const value = event.options?.includes("Next page")
                  ? "Next page"
                  : event.options?.at(-1);
                assert.ok(
                  value && event.options?.includes(value) && recordedGoal,
                );
                if (value === "Share this exact text") {
                  assert.match(line, /SEALED-ROLES-SNAPSHOT/u);
                  reviewedLiveRead = true;
                }
                if (
                  line.includes("roles-worker/precise") &&
                  line.includes("Maximum model calls: 2")
                )
                  sawWorkerReview = true;
                if (
                  line.includes("can recursively find names") &&
                  line.includes("search-root")
                )
                  sawSearchReview = true;
                if (value === "Approve this delegation") {
                  assert.equal(workerStep, [0, 2, 8][approvals]);
                  approvals++;
                }
                send({ type: "extension_ui_response", id: event.id, value });
              }
            }
            if (event.type === "response" && event.id === "goal") {
              assert.ok(
                event.success && recordedGoal && privateInputs.length === 0,
              );
              assert.equal(primaryStep, 0);
              prompt();
            }
            if (event.type === "agent_settled")
              send({ type: "get_state", id: "state" });
            if (event.type === "response" && event.id === "state") {
              if (failure) throw failure;
              assert.equal(
                checked(NativeState, JSON.parse(line)).data.model.id,
                "native",
              );
              assert.equal(refusal, agent === "other");
              done = true;
              break;
            }
          }
          if (failure) throw failure;
          assert.ok(done);
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          try {
            await closed;
          } finally {
            clearTimeout(stop);
          }
        }
      }
      await launch("coordinator");
      assert.equal(primaryStep, 10);
      assert.equal(workerStep, 8);
      assert.equal(approvals, 3);
      assert.equal(sawSearchReview, true);
      assert.deepEqual((await readdir(cwd)).sort(), [
        "docs",
        "note.txt",
        "private.txt",
        "search-root",
      ]);

      const name = (await readdir(sessions)).find((path) =>
        path.endsWith(".jsonl"),
      );
      assert.ok(name);
      const saved = join(sessions, name);
      const persisted = await readFile(saved, "utf8");
      assert.doesNotMatch(persisted, privateGoal);
      assert.doesNotMatch(
        persisted,
        /WORKER-FINDING-ONLY|DEFAULT-FINDING-ONLY|PRIVATE-WORKER-ANSWER|SEALED-ROLES-SNAPSHOT/u,
      );

      await writeFile(join(agents, "coordinator.md"), coordinator());
      await launch("coordinator", saved);
      assert.equal(primaryStep, 12);
      assert.equal(workerStep, 8);
      await launch("other", saved);
      assert.equal(primaryStep, 12);
      assert.equal(workerStep, 8);
    } finally {
      provider.close();
      provider.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  },
  65_000,
);
