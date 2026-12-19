import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { MemoryClient } from "../../../src/memory/client.ts";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const Text = Type.Object({ content: Type.String() });
const Body = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const State = Type.Object({
  phase: Type.String(),
  id: Type.Optional(Type.String()),
});
const finalReport = "CHILD-FINAL-REPORT";
const leafReport = "INERT-LEAF-REPORT";
const leafTask = "ONE-EXACT-LEAF-TASK";

const grammar =
  "*** Begin Patch\n*** Add File: leaf-draft.txt\n+Synthetic leaf syntax fixture\n*** End Patch";
const grammarTool = "harmony_check_patch_syntax";
const variants = [
  "off",
  "revoked",
  "allowed",
  "root-denied",
  "child-denied",
  "leaf-denied",
  "definition-denied",
  "revoked-after-grammar",
] as const;

for (const mode of variants) {
  const revoke = mode === "revoked" || mode === "revoked-after-grammar";
  const configured = mode !== "off" && mode !== "revoked";
  const canParse = mode === "allowed" || mode === "revoked-after-grammar";
  const patchPolicy = (role: string) => ({
    action: "patch.syntax",
    resource: "patch",
    effect: mode === role + "-denied" ? "deny" : "allow",
  });
  test.skipIf(!piCli || process.platform !== "linux")(
    "Pi reviews both directions of child-owned delegation and enforces leaf Patch Syntax scope: " +
      mode,
    async () => {
      assert.ok(piCli);
      const dir = await mkdtemp(join(tmpdir(), "harmony-child-secondary-"));
      const home = join(dir, "home");
      const project = join(dir, "project");
      const agents = join(home, ".pi", "harmony", "agents");
      const leaf = join(agents, "reader.md");
      await Promise.all([mkdir(agents, { recursive: true }), mkdir(project)]);
      await writeFile(
        join(agents, "reviewer.md"),
        "---\nrole: primary\nname: Child reviewer\ndescription: Review task text.\npermission_profile: child\n---\nUse one secondary if needed.",
      );
      await writeFile(
        leaf,
        "---\nrole: secondary\nname: Leaf reader\ndescription: Read a task.\npermission_profile: leaf\n" +
          (mode === "definition-denied"
            ? 'deny: [{"action":"patch.syntax","resource":"patch"}]\n'
            : "") +
          "---\nAnswer briefly.",
      );
      await writeFile(join(project, "note.txt"), "PRIVATE-CHILD-SNAPSHOT");
      await new MemoryClient(harmonyBin, home).change({
        action: "set",
        slot: "detail",
        value: "balanced",
        expected: null,
      });
      const rootMemory = /\[stated\] detail = balanced/u;
      let rootTurns = 0;
      let childCalls = 0;
      let workerCalls = 0;
      let job: string | undefined;
      let review = 0;
      let dropped = false;
      let sawReport = false;
      let failure: unknown;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const body = checked(Body, JSON.parse(raw));
          const completion = (reply: object): void => {
            res
              .writeHead(200, { "Content-Type": "application/json" })
              .end(JSON.stringify({ model: body.model, choices: [reply] }));
          };
          if (req.url === "/child/chat/completions") {
            assert.equal(req.headers.authorization, undefined);
            assert.doesNotMatch(raw, rootMemory);
            assert.doesNotMatch(raw, /harmony_memory|harmony_operator_memory/u);
            assert.doesNotMatch(
              raw,
              /ROOT-PRIVATE-HISTORY|root-fixture-credential/u,
            );
            childCalls++;
            if (childCalls === 1) {
              assert.equal(review, 1);
              assert.deepEqual(
                body.tools?.map((tool) => tool.function.name),
                ["request_secondary"],
              );
              completion({
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "leaf-1",
                      type: "function",
                      function: {
                        name: "request_secondary",
                        arguments: JSON.stringify({ task: leafTask }),
                      },
                    },
                  ],
                },
              });
            } else {
              assert.equal(revoke, false);
              assert.equal(childCalls, 2);
              assert.equal(review, 3);
              assert.equal(body.tools, undefined);
              assert.match(raw, new RegExp(leafReport, "u"));
              completion({
                finish_reason: "stop",
                message: { role: "assistant", content: finalReport },
              });
            }
            return;
          }
          if (req.url === "/leaf/chat/completions") {
            workerCalls++;
            const grammarTurn = canParse && workerCalls === 1;
            assert.equal(review, 2);
            assert.deepEqual(
              body.tools?.map((tool) => tool.function.name),
              grammarTurn ? [grammarTool] : undefined,
            );
            assert.equal(req.headers.authorization, undefined);
            assert.equal(body.messages.length, workerCalls === 1 ? 2 : 4);
            if (workerCalls === 2) {
              assert.ok(canParse);
              const receipt = JSON.parse(
                checked(Text, body.messages.at(-1)).content,
              );
              assert.equal(receipt.status, "valid");
              assert.deepEqual(
                receipt.operations.map(
                  ({ kind, path }: { kind: string; path: string }) => [
                    kind,
                    path,
                  ],
                ),
                [["add", "leaf-draft.txt"]],
              );
            }
            assert.doesNotMatch(raw, rootMemory);
            assert.doesNotMatch(raw, /harmony_memory|harmony_operator_memory/u);
            assert.doesNotMatch(
              raw,
              /PRIVATE-CHILD-SNAPSHOT|ROOT-PRIVATE-HISTORY|root-fixture-credential/u,
            );
            assert.match(raw, new RegExp(leafTask, "u"));
            if (grammarTurn) {
              completion({
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "leaf-grammar",
                      type: "function",
                      function: {
                        name: grammarTool,
                        arguments: JSON.stringify({ patchText: grammar }),
                      },
                    },
                  ],
                },
              });
            } else if (revoke) {
              res.on("close", () => {
                dropped = true;
              });
              await writeFile(leaf, "Revoked by operator.\n");
            } else
              completion({
                finish_reason: "stop",
                message: { role: "assistant", content: leafReport },
              });
            return;
          }
          assert.equal(req.url, "/root/chat/completions");
          assert.match(raw, rootMemory);
          assert.doesNotMatch(raw, /PRIVATE-CHILD-SNAPSHOT|INERT-LEAF-REPORT/u);
          const turn = rootTurns++;
          let command: object | undefined;
          if (!turn)
            command = {
              action: "open",
              task: "Analyze the note",
              files: ["note.txt"],
            };
          else {
            const last = checked(Text, body.messages.at(-1)).content;
            if (last.includes(finalReport)) {
              assert.equal(revoke, false);
              sawReport = true;
            } else {
              const state = checked(State, JSON.parse(last));
              if (turn === 1) {
                assert.equal(state.phase, "approved");
                job = state.id;
              }
              assert.ok(job);
              assert.ok(turn < 22, "Last child state: " + state.phase);
              if (state.phase === "failed" || state.phase === "cancelled") {
                assert.ok(revoke);
                assert.equal(state.phase, "cancelled");
              } else {
                await Bun.sleep(150);
                command = { action: "follow", id: job };
              }
            }
          }
          const frame = (delta: object, stop: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              model: body.model,
              choices: [{ index: 0, delta, finish_reason: stop }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            (command
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-" + turn,
                        type: "function",
                        function: {
                          name: "harmony_primary_child",
                          arguments: JSON.stringify(command),
                        },
                      },
                    ],
                  },
                  null,
                ) + frame({}, "tool_calls")
              : frame({ role: "assistant", content: "Verified" }, "stop")) +
              "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          res.writeHead(500).end();
        }
      });
      try {
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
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
            "--no-prompt-templates",
            "--no-session",
            "-e",
            fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
            "--provider",
            "primary-fixture",
            "--model",
            "primary",
          ],
          {
            cwd: project,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              HARMONY_READ_ROOT: project,
              HARMONY_PRIMARY_AGENT: "harmony",
              HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/root",
              HARMONY_ORCHESTRATOR_PILOT: "1",
              HARMONY_FIXTURE_ROOT_MEMORY: "1",
              HARMONY_ORCHESTRATOR_CHILD: JSON.stringify({
                id: "reviewer",
                profile: "child",
                model: "child",
                url: origin + "/child/chat/completions",
                files: ["note.txt"],
                secondary: {
                  id: "reader",
                  profile: "leaf",
                  model: "worker",
                  url: origin + "/leaf/chat/completions",
                  patch_syntax: configured,
                },
              }),
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "root",
                profiles: {
                  root: [
                    { action: "delegate", resource: "*", effect: "ask" },
                    { action: "read", resource: "note.txt", effect: "allow" },
                    patchPolicy("root"),
                  ],
                  child: [
                    { action: "read", resource: "note.txt", effect: "allow" },
                    { action: "delegate", resource: "reader", effect: "ask" },
                    patchPolicy("child"),
                  ],
                  leaf: configured
                    ? [patchPolicy("leaf")]
                    : [{ action: "*", resource: "*", effect: "deny" }],
                },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 35_000);
        const lines = createInterface({ input: child.stdout });
        const send = (record: object): boolean =>
          child.stdin.write(JSON.stringify(record) + "\n");
        let settled = false;
        let seenLeafTask = false;
        let seenLeafReport = false;
        let seenGrammarReview = false;
        try {
          send({
            type: "prompt",
            id: "memory-enable",
            message: "/harmony memory enable",
          });
          for await (const line of lines) {
            const event = parseRpcEvent(line);
            if (event?.type === "response" && event.id === "memory-enable") {
              assert.ok(event.success, event.error);
              send({
                type: "prompt",
                id: "run",
                message: "ROOT-PRIVATE-HISTORY",
              });
              continue;
            }
            if (
              event?.type === "extension_ui_request" &&
              event.method === "select" &&
              line.includes("Enable Memory for this primary?")
            ) {
              const selected = event.options?.at(-1);
              assert.ok(
                selected === "Enable for this session" ||
                  selected === "Next page",
              );
              send({
                type: "extension_ui_response",
                id: event.id,
                value: selected,
              });
              continue;
            }
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
            if (
              event?.type !== "extension_ui_request" ||
              event.method !== "select"
            )
              continue;
            if (line.includes(leafTask)) seenLeafTask = true;
            if (line.includes(leafReport)) seenLeafReport = true;
            if (line.includes("secondary may check the grammar of one patch"))
              seenGrammarReview = true;
            const option = event.options?.at(-1);
            assert.ok(
              option === "Open child" ||
                option === "Next page" ||
                option === "Approve once",
            );
            if (option !== "Next page") {
              review++;
              if (review === 2) assert.ok(seenLeafTask);
              if (review === 3) assert.ok(seenLeafReport);
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: option,
            });
          }
        } finally {
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          await closed;
        }
        if (failure) throw failure;
        assert.ok(settled);
        assert.equal(workerCalls, canParse ? 2 : 1);
        assert.equal(seenGrammarReview, canParse);
        assert.equal(
          await readFile(join(project, "note.txt"), "utf8"),
          "PRIVATE-CHILD-SNAPSHOT",
        );
        await assert.rejects(readFile(join(project, "leaf-draft.txt")), {
          code: "ENOENT",
        });
        assert.equal(childCalls, revoke ? 1 : 2);
        assert.equal(review, revoke ? 2 : 3);
        assert.equal(dropped, revoke);
        assert.equal(sawReport, !revoke);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
    45_000,
  );
}
