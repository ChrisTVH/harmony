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
const evidence = "exact-child-evidence-3e60";
const report = "isolated-child-report-99be";
const name = "harmony_primary_child";

const syntaxTool = "harmony_check_patch_syntax";
const patchText =
  "*** Begin Patch\n*** Add File: draft.txt\n+Synthetic grammar fixture\n*** End Patch";
const moreThan128Operations = [
  "*** Begin Patch",
  ...Array.from({ length: 129 }, (_, index) => "*** Delete File: p" + index),
  "*** End Patch",
].join("\n");

for (const grammar of [
  "off",
  "allowed",
  "parser-limit",
  "child-denied",
  "ancestor-denied",
] as const)
  test.skipIf(!piCli || process.platform !== "linux")(
    "Pi pilot uses consent, child Patch Syntax policy and one-time report delivery: " +
      grammar,
    async () => {
      assert.ok(piCli);
      const dir = await mkdtemp(join(tmpdir(), "harmony-primary-wire-"));
      const root = join(dir, "project");
      const home = join(dir, "home");
      const agents = join(home, ".pi", "harmony", "agents");
      await Promise.all([mkdir(root), mkdir(agents, { recursive: true })]);
      await writeFile(
        join(agents, "reviewer.md"),
        "---\nrole: primary\nname: Fixture reviewer\ndescription: Report on approved notes.\npermission_profile: reviewer\n---\nSummarize strictly.",
      );
      await writeFile(join(root, "note.txt"), evidence);
      await writeFile(join(root, "restricted.txt"), "not-for-the-child");
      let mode: "normal" | "pilot" = "normal";
      let approved = false;
      let observedPreview = false;
      let observedGrammarReview = false;
      let observedReport = false;
      let childRequests = 0;
      const offersSyntax = grammar === "allowed" || grammar === "parser-limit";
      const expectedRequests = offersSyntax ? 2 : 1;
      const childSent = Promise.withResolvers<void>();
      let turns = 0;
      let polls = 0;
      let jobId: string | undefined;
      let failure: unknown;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const body = checked(Body, JSON.parse(raw));
          if (req.url === "/child/chat/completions") {
            assert.ok(approved);
            assert.equal(body.model, "child");
            const parseTurn = offersSyntax && childRequests === 0;
            assert.deepEqual(
              body.tools?.map((tool) => tool.function.name),
              parseTurn ? [syntaxTool] : undefined,
            );
            assert.equal(req.headers.authorization, undefined);
            assert.match(raw, new RegExp(evidence, "u"));
            assert.doesNotMatch(
              raw,
              /root-history-marker|root-fixture-credential|not-for-the-child/u,
            );
            childRequests++;
            if (parseTurn) {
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
                            id: "child-grammar",
                            type: "function",
                            function: {
                              name: syntaxTool,
                              arguments: JSON.stringify({
                                patchText:
                                  grammar === "parser-limit"
                                    ? moreThan128Operations
                                    : patchText,
                              }),
                            },
                          },
                        ],
                      },
                    },
                  ],
                }),
              );
              return;
            }
            if (grammar === "allowed") {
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
                [["add", "draft.txt"]],
              );
            }
            if (grammar === "parser-limit") {
              assert.deepEqual(
                JSON.parse(checked(Text, body.messages.at(-1)).content),
                { status: "limit_exceeded", reason: "parser_limit" },
              );
            }
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [
                  {
                    finish_reason: "stop",
                    message: { role: "assistant", content: report },
                  },
                ],
              }),
              childSent.resolve,
            );
            return;
          }
          assert.equal(req.url, "/primary/chat/completions");
          assert.doesNotMatch(
            raw,
            /exact-child-evidence-3e60|not-for-the-child/u,
          );
          let next: object | undefined;
          if (mode === "normal")
            assert.ok(!body.tools?.some((item) => item.function.name === name));
          else {
            assert.ok(body.tools?.some((item) => item.function.name === name));
            const turn = turns++;
            const last =
              turn === 0 ? "" : checked(Text, body.messages.at(-1)).content;
            if (turn === 0)
              next = {
                action: "open",
                task: "Refuse a denied file.",
                files: ["restricted.txt"],
              };
            else if (turn === 1) {
              assert.equal(
                checked(State, JSON.parse(last)).phase,
                "unavailable_or_denied",
              );
              assert.equal(childRequests, 0);
              next = {
                action: "open",
                task: "Summarize the exact note.",
                files: ["note.txt"],
              };
            } else if (turn === 2) {
              const result = checked(State, JSON.parse(last));
              assert.equal(result.phase, "approved");
              jobId = result.id;
              assert.ok(jobId);
              await Promise.race([childSent.promise, Bun.sleep(4000)]);
              assert.equal(
                childRequests,
                expectedRequests,
                "The approved child did not reach its route.",
              );
              next = { action: "follow", id: jobId };
            } else if (last.includes(report)) {
              assert.equal(observedReport, false);
              observedReport = true;
              assert.equal(childRequests, expectedRequests);
              next = { action: "follow", id: jobId };
            } else if (checked(State, JSON.parse(last)).phase !== "reported") {
              assert.ok(++polls < 10, "Last orchestration status: " + last);
              await Bun.sleep(150);
              next = { action: "follow", id: jobId };
            } else {
              assert.doesNotMatch(raw, new RegExp(report, "u"));
              assert.equal(childRequests, expectedRequests);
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
            (next
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-" + turns,
                        type: "function",
                        function: { name, arguments: JSON.stringify(next) },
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
        for (const attempt of (grammar === "off"
          ? ["normal", "pilot"]
          : ["pilot"]) as readonly ("normal" | "pilot")[]) {
          mode = attempt;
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
              cwd: root,
              stdio: ["pipe", "pipe", "inherit"],
              env: {
                HOME: home,
                PATH: process.env.PATH,
                TERM: "dumb",
                PI_OFFLINE: "1",
                HARMONY_BIN: harmonyBin,
                HARMONY_READ_ROOT: root,
                HARMONY_PRIMARY_AGENT: "harmony",
                HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
                HARMONY_ORCHESTRATOR_PILOT: mode === "pilot" ? "1" : "0",
                HARMONY_ORCHESTRATOR_CHILD: JSON.stringify({
                  id: "reviewer",
                  profile: "reviewer",
                  url: origin + "/child/chat/completions",
                  model: "child",
                  files: ["note.txt", "restricted.txt"],
                  patch_syntax: grammar !== "off",
                }),
                HARMONY_PERMISSION_RULES: JSON.stringify({
                  profile: "root",
                  profiles: {
                    root: [
                      {
                        action: "delegate",
                        resource: "reviewer",
                        effect: "ask",
                      },
                      { action: "read", resource: "*.txt", effect: "allow" },
                      {
                        action: "patch.syntax",
                        resource: "patch",
                        effect:
                          grammar === "ancestor-denied" ? "deny" : "allow",
                      },
                    ],
                    reviewer: [
                      { action: "read", resource: "note.txt", effect: "allow" },
                      {
                        action: "read",
                        resource: "restricted.txt",
                        effect: "deny",
                      },
                      {
                        action: "patch.syntax",
                        resource: "patch",
                        effect: grammar === "child-denied" ? "deny" : "allow",
                      },
                    ],
                  },
                }),
              },
            },
          );
          const closed = once(child, "close");
          const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
          const lines = createInterface({ input: child.stdout });
          const send = (record: object): boolean =>
            child.stdin.write(JSON.stringify(record) + "\n");
          let settled = false;
          try {
            send({ type: "prompt", id: "run", message: "root-history-marker" });
            for await (const line of lines) {
              const event = parseRpcEvent(line);
              if (event?.type === "agent_settled") {
                settled = true;
                break;
              }
              if (
                event?.type !== "extension_ui_request" ||
                event.method !== "select"
              )
                continue;
              assert.equal(mode, "pilot");
              assert.equal(childRequests, 0);
              if (line.includes(evidence)) observedPreview = true;
              if (line.includes("check the grammar of one patch"))
                observedGrammarReview = true;
              const option = event.options?.at(-1);
              assert.ok(option === "Open child" || option === "Next page");
              if (option === "Open child") {
                assert.ok(observedPreview);
                approved = true;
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
        }
        assert.ok(approved);
        assert.ok(observedReport);
        assert.equal(childRequests, expectedRequests);
        assert.ok(turns >= 5);
        assert.equal(observedGrammarReview, offersSyntax);
        assert.equal(await readFile(join(root, "note.txt"), "utf8"), evidence);
        await assert.rejects(readFile(join(root, "draft.txt")), {
          code: "ENOENT",
        });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
    70_000,
  );
