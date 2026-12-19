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

const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(
    Type.Object({ role: Type.String(), content: Type.Unknown() }),
  ),
  tools: Type.Optional(Type.Array(Type.Unknown())),
});
const Second = Type.Object(
  {
    task: Type.String(),
    instructions: Type.String(),
    approved_analysis: Type.Object(
      { summary: Type.String(), findings: Type.Array(Type.String()) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const Prior = Type.Object(
  {
    task: Type.String(),
    instructions: Type.String(),
    approved_prior_report: Type.Object(
      { summary: Type.String(), findings: Type.Array(Type.String()) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const Wrapped = Type.Object({ task: Type.String() });
const analysis = {
  summary: "PRIVATE_INTERMEDIATE_FIXTURE",
  findings: ["One observation"],
};
const synthesis = { summary: "PRIVATE_FINAL_FIXTURE", findings: [] };
const agent =
  "---\nrole: secondary\nname: Fixture\ndescription: Approved analysis only.\nmodel: roles-worker/precise\n---\nReport observations.";
const task = "Summarize the approved analysis.";
const note = "PRIVATE_SNAPSHOT_FIXTURE";

for (const variant of [
  "disabled",
  "valid",
  "invalid",
  "cancel-second",
  "revoked",
  "ineligible",
  "budget",
  "byte-budget",
  "worker-low-steps",
  "compose-low-steps",
  "agent-low-steps",
  "worker-disabled",
  "worker-valid",
  "worker-cancel",
  "worker-revoked",
  "worker-changed",
  "grammar-valid",
  "grammar-denied",
  "grammar-revoked",
  "worker-grammar",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    "Pi verifies fixed Code Mode composition: " + variant,
    async () => {
      assert.ok(piCli);
      const box = await mkdtemp(join(tmpdir(), "harmony-composition-"));
      const cwd = join(box, "project"),
        home = join(box, "home"),
        sessions = join(box, "sessions");
      const agents = join(home, ".pi", "harmony", "agents"),
        synth = join(agents, "synth.md");
      const worker = variant.startsWith("worker-");
      const grammar =
        variant.startsWith("grammar-") || variant === "worker-grammar";
      const projectFile = join(cwd, "must-not-change.txt");
      const reads = variant === "worker-valid";
      const byteBudget = variant === "byte-budget";
      const lowSteps = variant.endsWith("-low-steps");
      const usesFiles =
        reads ||
        variant === "worker-changed" ||
        lowSteps ||
        variant === "budget" ||
        byteBudget;
      const delivered = [
        "valid",
        "budget",
        "worker-valid",
        "grammar-valid",
        "worker-grammar",
      ].includes(variant);
      const budget = variant === "budget";
      const blocked =
        lowSteps ||
        [
          "disabled",
          "ineligible",
          "worker-disabled",
          "grammar-denied",
        ].includes(variant);
      const code =
        "// @options: " +
        JSON.stringify({
          delegate: worker
            ? {
                kind: "worker",
                agent: "reader",
                task: "Analyze fixture.",
                followup: task,
                ...(usesFiles ? { files: ["note.txt"] } : {}),
                ...(grammar ? { patch_syntax: true } : {}),
              }
            : variant === "agent-low-steps"
              ? {
                  kind: "agent",
                  agent: "reader",
                  task: "Analyze fixture.",
                  files: ["note.txt"],
                }
              : {
                  kind: "compose",
                  analysis: {
                    agent: "reader",
                    task: "Analyze fixture.",
                    ...(usesFiles ? { files: ["note.txt"] } : {}),
                    ...(grammar ? { patch_syntax: true } : {}),
                  },
                  synthesis: {
                    agent: variant === "ineligible" ? "unknown" : "synth",
                    task,
                  },
                },
        }) +
        "\n;";
      let sourceCalls = 0,
        secondCalls = 0,
        mainCalls = 0,
        approvals = 0;
      let sawSecondReview = false;
      let sawBudgetRejection = false;
      let sawPreflightRejection = false;
      const readReply = (id: string): object => ({
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "read_snapshot", arguments: '{"index":1}' },
            },
          ],
        },
      });
      let failure: unknown;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const wire = checked(Request, JSON.parse(raw));
          if (req.url === "/worker/chat/completions") {
            assert.doesNotMatch(
              raw,
              /primary-private-fixture|fixture-primary-key/u,
            );
            let result: object;
            if (worker ? approvals === 2 : wire.messages.length === 1) {
              secondCalls++;
              assert.equal(approvals, 2);
              if (worker) {
                assert.equal(
                  wire.messages.length,
                  secondCalls === 1 ? 2 : 4,
                  "No previous assistant or tool transcript is inherited.",
                );
                if (secondCalls === 1)
                  assert.doesNotMatch(raw, new RegExp(note, "u"));
                else assert.match(raw, new RegExp(note, "u"));
                const wrapper = checked(
                  Wrapped,
                  JSON.parse(checked(Type.String(), wire.messages[1]?.content)),
                );
                const prompt = checked(Prior, JSON.parse(wrapper.task));
                assert.deepEqual(prompt.approved_prior_report, analysis);
                assert.equal(prompt.task, task);
                assert.equal(Boolean(wire.tools?.length), usesFiles);
                assert.doesNotMatch(raw, /Analyze fixture/u);
              } else {
                assert.doesNotMatch(raw, new RegExp(note, "u"));
                assert.equal(wire.tools, undefined);
                const prompt = checked(
                  Second,
                  JSON.parse(checked(Type.String(), wire.messages[0]?.content)),
                );
                assert.deepEqual(prompt.approved_analysis, analysis);
                assert.equal(prompt.task, task);
              }
              result =
                reads && secondCalls === 1
                  ? readReply("followup-read")
                  : {
                      finish_reason: "stop",
                      message: {
                        role: "assistant",
                        content: JSON.stringify(synthesis),
                      },
                    };
            } else {
              const turn = ++sourceCalls;
              assert.equal(approvals, 1);
              assert.match(raw, /Analyze fixture/u);
              if (grammar && turn === 1) {
                assert.deepEqual(
                  (wire.tools as { function: { name: string } }[]).map(
                    (tool) => tool.function.name,
                  ),
                  ["harmony_check_patch_syntax"],
                );
                if (variant === "grammar-revoked")
                  await writeFile(
                    join(agents, "reader.md"),
                    agent + "\nChanged before syntax validation.",
                  );
                result = {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "grammar-fixture",
                        type: "function",
                        function: {
                          name: "harmony_check_patch_syntax",
                          arguments: JSON.stringify({
                            patchText:
                              "*** Begin Patch\n*** Add File: must-not-change.txt\n+SYNTHETIC_GRAMMAR_TEXT\n*** End Patch",
                          }),
                        },
                      },
                    ],
                  },
                };
              } else if (
                ((budget || byteBudget) && turn < 5) ||
                (reads && turn === 1)
              ) {
                assert.ok(wire.tools?.length);
                result = readReply("read-" + turn);
              } else {
                assert.equal(Boolean(wire.tools?.length), worker && usesFiles);
                if (budget || reads) assert.match(raw, new RegExp(note, "u"));
                if (grammar) {
                  assert.equal(turn, 2);
                  const receipt = JSON.parse(
                    checked(Type.String(), wire.messages.at(-1)?.content),
                  );
                  assert.equal(receipt.status, "valid");
                  assert.doesNotMatch(raw, /FILE-CONTENT-MUST-STAY-PRIVATE/u);
                }
                const output =
                  variant === "invalid"
                    ? JSON.stringify({ ...analysis, next: "unexpected" })
                    : JSON.stringify(analysis);
                result = {
                  finish_reason: "stop",
                  message: { role: "assistant", content: output },
                };
              }
            }
            res
              .writeHead(200, { "Content-Type": "application/json" })
              .end(JSON.stringify({ model: wire.model, choices: [result] }));
            return;
          }
          assert.equal(req.url, "/primary/chat/completions");
          const turn = mainCalls++;
          if (byteBudget && turn === 1)
            sawBudgetRejection = raw.includes(
              "The next model request was not sent",
            );
          if (lowSteps && turn === 1)
            sawPreflightRejection = raw.includes(
              "does not have enough model calls",
            );
          assert.doesNotMatch(
            raw,
            new RegExp(analysis.summary + "|" + note, "u"),
          );
          if (delivered && turn === 1)
            assert.match(raw, new RegExp(synthesis.summary, "u"));
          else assert.doesNotMatch(raw, new RegExp(synthesis.summary, "u"));
          const frame = (delta: object, finish_reason: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "composition",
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
                        id: "compose-fixture",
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
        const reader = lowSteps
          ? agent.replace("\n---", "\nmax_steps: 1\n---")
          : agent;
        await Promise.all([
          writeFile(join(agents, "reader.md"), reader),
          writeFile(synth, agent),
          ...(grammar
            ? [writeFile(projectFile, "FILE-CONTENT-MUST-STAY-PRIVATE")]
            : []),
          ...(!lowSteps
            ? [
                writeFile(
                  join(cwd, "note.txt"),
                  byteBudget ? note + "\\".repeat(4000) : note,
                ),
              ]
            : []),
        ]);
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const origin = "http://127.0.0.1:" + address.port;
        const cli = piCli;
        const launch = (session?: string) =>
          spawn(
            process.execPath,
            [
              cli,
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
                HARMONY_CODEMODE_DELEGATE: "1",
                HARMONY_CODEMODE_COMPOSE: variant === "disabled" ? "0" : "1",
                HARMONY_CODEMODE_WORKER:
                  variant === "worker-disabled" ? "0" : "1",
                HARMONY_READ_ROOT: cwd,
                HARMONY_ROLES_FIXTURE_ORIGIN: origin,
                HARMONY_SECONDARY_ENABLED: "1",
                HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
                HARMONY_SECONDARY_MODEL: "precise",
                HARMONY_SECONDARY_PROFILES: JSON.stringify([
                  { id: "reader", files: ["note.txt"], question: false },
                  { id: "synth", files: [], question: false },
                ]),
                HARMONY_PERMISSION_RULES: JSON.stringify({
                  profile: "scripts",
                  ...(variant === "grammar-denied"
                    ? { secondary_baseline: "no-grammar" }
                    : {}),
                  profiles: {
                    "no-grammar": [
                      {
                        action: "patch.syntax",
                        effect: "deny",
                        resource: "patch",
                      },
                    ],
                    scripts: [
                      { action: "delegate", effect: "allow", resource: "*" },
                      { action: "read", effect: "allow", resource: "note.txt" },
                      ...(grammar
                        ? [
                            {
                              action: "patch.syntax",
                              effect: "allow",
                              resource: "patch",
                            },
                          ]
                        : []),
                    ],
                  },
                }),
              },
            },
          );
        const child = launch();
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 32_000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object) => {
          child.stdin.write(JSON.stringify(value) + "\n");
        };
        let settled = 0,
          sawAnalysis = false;
        try {
          send({ type: "prompt", message: "primary-private-fixture" });
          for await (const line of lines) {
            assert.doesNotMatch(line, new RegExp(synthesis.summary, "u"));
            const event = parseRpcEvent(line);
            if (
              event?.type === "extension_ui_request" &&
              event.options &&
              event.id
            ) {
              const second = line.includes(
                worker ? "worker follow-up (2/2)" : "synthesis model (2/2)",
              );
              sawSecondReview ||= second;
              if (second) {
                assert.equal(secondCalls, 0);
                sawAnalysis ||= line.includes(analysis.summary);
              } else assert.equal(sourceCalls, 0);
              const last = event.options.at(-1);
              assert.ok(last);
              let reply = last;
              if (second && last === "Send this approved task") {
                if (variant === "cancel-second" || variant === "worker-cancel")
                  reply = "Cancel";
                if (variant === "revoked" || variant === "worker-revoked") {
                  await writeFile(
                    variant === "revoked" ? synth : join(agents, "reader.md"),
                    agent + "\nChanged during approval.",
                  );
                }
                if (variant === "worker-changed")
                  await writeFile(join(cwd, "note.txt"), "New revision.");
              }
              if (reply === "Send this approved task") approvals++;
              send({
                type: "extension_ui_response",
                id: event.id,
                value: reply,
              });
            } else {
              assert.doesNotMatch(
                line,
                new RegExp(analysis.summary + "|" + note, "u"),
              );
            }
            if (event?.type === "agent_settled") {
              settled++;
              if (delivered && settled === 1)
                send({
                  type: "prompt",
                  message: "Continue without running the plan again.",
                });
              else break;
            }
          }
          if (failure) throw failure;
          assert.equal(settled, delivered ? 2 : 1);
          if (lowSteps) {
            assert.equal(approvals, 0);
            assert.ok(
              sawPreflightRejection,
              "Feasibility is checked before opening the missing fixture snapshot.",
            );
          }
          if (byteBudget) {
            assert.ok(sourceCalls > 0 && sourceCalls < 5);
            assert.ok(
              sawBudgetRejection,
              "The primary receives the definite pre-dispatch rejection, not a transport error.",
            );
          } else
            assert.equal(
              sourceCalls,
              blocked
                ? 0
                : budget
                  ? 5
                  : reads ||
                      variant === "grammar-valid" ||
                      variant === "worker-grammar"
                    ? 2
                    : 1,
            );
          assert.equal(secondCalls, delivered ? (reads ? 2 : 1) : 0);
          assert.equal(
            sawSecondReview,
            !blocked &&
              variant !== "invalid" &&
              variant !== "grammar-revoked" &&
              !byteBudget,
          );
          if (sawSecondReview) assert.ok(sawAnalysis);
          if (grammar)
            assert.equal(
              await readFile(projectFile, "utf8"),
              "FILE-CONTENT-MUST-STAY-PRIVATE",
            );
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        for (const file of (await readdir(sessions)).filter((file) =>
          file.endsWith(".jsonl"),
        )) {
          const session = join(sessions, file);
          const saved = await readFile(session, "utf8");
          assert.doesNotMatch(
            saved,
            new RegExp(
              analysis.summary + "|" + synthesis.summary + "|" + note,
              "u",
            ),
          );
          if (variant !== "worker-valid") continue;
          const calls: [number, number, number] = [
            sourceCalls,
            secondCalls,
            mainCalls,
          ];
          const reopened = launch(session);
          const exited = once(reopened, "close");
          const kill = setTimeout(() => reopened.kill("SIGKILL"), 12_000);
          const rows = createInterface({ input: reopened.stdout });
          let ready = false;
          try {
            reopened.stdin.write(
              JSON.stringify({ type: "get_state", id: "reopened" }) + "\n",
            );
            for await (const line of rows) {
              const event = parseRpcEvent(line);
              if (event?.type === "response" && event.id === "reopened") {
                ready = true;
                break;
              }
            }
          } finally {
            rows.close();
            reopened.stdin.end();
            await exited;
            clearTimeout(kill);
          }
          assert.ok(ready);
          assert.deepEqual(
            [sourceCalls, secondCalls, mainCalls],
            calls,
            "Reopening must not reconnect an ephemeral worker.",
          );
          assert.equal(await readFile(session, "utf8"), saved);
        }
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(box, { recursive: true, force: true });
      }
    },
    42_000,
  );
}
