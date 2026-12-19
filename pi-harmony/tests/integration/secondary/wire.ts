import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const Content = Type.Object({ content: Type.String() });
const Job = Type.Object({ job_id: Type.String(), status: Type.String() });
const Proposal = Type.Object({
  job_id: Type.String(),
  status: Type.Literal("proposal_ready"),
  candidate_id: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const patch =
  "*** Begin Patch\n*** Add File: draft.txt\n+draft-probe\n*** End Patch";
const ReviewInput = Type.Object({
  proposal: Type.Object({ id: Type.String(), patch: Type.String() }),
});
const jsonEvidence = '{"id":"check-raw-fixture"}';
const JsonReceipt = Type.Object(
  {
    check: Type.Literal("json.syntax"),
    version: Type.Literal(1),
    index: Type.Literal(1),
    input_digest: Type.String(),
    result: Type.Object(
      { status: Type.Literal("valid") },
      { additionalProperties: false },
    ),
    candidate_id: Type.String(),
  },
  { additionalProperties: false },
);
const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  parallel_tool_calls: Type.Optional(Type.Boolean()),
  temperature: Type.Optional(Type.Number()),
  top_p: Type.Optional(Type.Number()),
  reasoning_effort: Type.Optional(Type.String()),
  max_tokens: Type.Optional(Type.Integer()),
  max_completion_tokens: Type.Optional(Type.Integer()),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi delegates read-only snapshots, waits for the operator and cancels without sending work",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-secondary-"));
    const project = join(dir, "project");
    const cwd = join(project, "src");
    const home = join(dir, "home");
    const agents = join(home, ".pi", "harmony", "agents");
    await Promise.all([
      mkdir(cwd, { recursive: true }),
      mkdir(agents, { recursive: true }),
    ]);
    await mkdir(join(agents, "system"));
    await writeFile(
      join(agents, "system", "AGENTS.md"),
      "SHARED-WORKER-GUIDANCE-FIXTURE",
    );
    await writeFile(
      join(agents, "system", "secondary-behavior.md"),
      "SECONDARY-WORKER-GUIDANCE-FIXTURE",
    );
    await writeFile(
      join(agents, "system", "primary-behavior.md"),
      "PRIMARY-ONLY-GUIDANCE-FIXTURE",
    );
    await writeFile(
      join(agents, "reader.md"),
      "---\nrole: secondary\nname: Fixture reader\ndescription: Review approved snapshots.\nmodel: worker-fixture/precise\ntemperature: 0\ntop_p: 0.75\nmax_steps: 3\n---\nAnalyze snapshots only.",
    );
    await writeFile(
      join(agents, "triage.md"),
      "---\nrole: secondary\nname: Fixture triage\ndescription: Summarize a task without questions.\n---\nSummarize the task without questions.",
    );
    await writeFile(
      join(agents, "coordinator.md"),
      "---\nrole: primary\nname: Fixture coordinator\ndescription: Coordinate approved work.\n---\nDo not activate this role.",
    );
    await writeFile(
      join(agents, "blocked.md"),
      "---\nrole: secondary\nname: Blocked fixture\ndescription: A profile denied by policy.\n---\nUse no files.",
    );
    await writeFile(
      join(agents, "implementer.md"),
      "---\nrole: secondary\nname: Implementer fixture\ndescription: Propose a patch as text.\n---\nPropose text only.",
    );
    await writeFile(
      join(agents, "reviewer.md"),
      "---\nrole: secondary\nname: Reviewer fixture\ndescription: Review approved proposals.\nmodel: worker-fixture/reasoning\nthinking: high\nmax_steps: 2\n---\nReview sealed text only.",
    );
    await writeFile(
      join(agents, "wrong-route.md"),
      "---\nrole: secondary\nname: Foreign route\ndescription: Incompatible fixture.\nmodel: primary-fixture/primary\n---\nNever disclose this.",
    );
    await writeFile(join(cwd, "note.txt"), "sealed fixture evidence");
    await writeFile(join(cwd, "evidence.json"), jsonEvidence);
    await writeFile(join(cwd, "blocked.json"), "{}");
    let modelTurn = 0;
    let workerTurn = 0;
    let operatorAnswered = false;
    let approvals = 0;
    let reviewedSnapshot = false;
    let failure: unknown;
    let activeJob: string | undefined;
    let candidateId: string | undefined;
    let sawExactReview = false;
    let sawJsonConsent = false;
    let sawDualConsent = false;
    let sawTunedConsent = false;
    const provider = createServer(async (req, res) => {
      try {
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const body = checked(Request, JSON.parse(raw));
        if (req.url === "/worker/chat/completions") {
          assert.equal(
            req.headers.authorization,
            "Bearer secondary-fixture-credential",
          );
          assert.doesNotMatch(
            raw,
            /primary-history-marker|primary-fixture-credential|secondary-fixture-credential|registry-only-fixture-credential/,
          );
          assert.equal(
            (raw.match(/SHARED-WORKER-GUIDANCE-FIXTURE/gu) ?? []).length,
            1,
          );
          assert.equal(
            (raw.match(/SECONDARY-WORKER-GUIDANCE-FIXTURE/gu) ?? []).length,
            1,
          );
          assert.ok(
            raw.indexOf("SHARED-WORKER-GUIDANCE-FIXTURE") <
              raw.indexOf("SECONDARY-WORKER-GUIDANCE-FIXTURE"),
          );
          assert.doesNotMatch(raw, /PRIMARY-ONLY-GUIDANCE-FIXTURE/);
          const turn = workerTurn++;
          assert.equal(
            body.model,
            turn < 3 ? "precise" : turn >= 5 ? "reasoning" : "primary",
          );
          assert.equal(body.temperature, turn < 3 ? 0 : undefined);
          assert.equal(body.top_p, turn < 3 ? 0.75 : undefined);
          assert.equal(body.reasoning_effort, turn >= 5 ? "max" : undefined);
          assert.equal(body.max_tokens, turn >= 5 ? undefined : 2048);
          assert.equal(
            body.max_completion_tokens,
            turn >= 5 ? 2048 : undefined,
          );
          assert.ok(sawTunedConsent);

          if (turn < 3) {
            assert.equal(
              body.parallel_tool_calls,
              turn < 2 ? false : undefined,
            );
            assert.deepEqual(
              body.tools?.map((tool) => tool.function.name),
              turn < 2
                ? ["scratch_files", "ask_operator", "read_snapshot"]
                : undefined,
            );
          } else if (turn >= 5) {
            assert.equal(
              body.parallel_tool_calls,
              turn === 5 || turn === 7 ? false : undefined,
            );
            assert.deepEqual(
              body.tools?.map((tool) => tool.function.name),
              turn === 5
                ? ["scratch_files", "check_snapshot_json"]
                : turn === 7
                  ? ["scratch_files", "check_snapshot_json", "read_snapshot"]
                  : undefined,
            );
            if (turn !== 8) assert.doesNotMatch(raw, /check-raw-fixture/);
          } else {
            assert.deepEqual(
              body.tools?.map((tool) => tool.function.name),
              ["scratch_files"],
            );
            assert.equal(body.parallel_tool_calls, false);
            if (turn === 3)
              assert.match(raw, /Summarize the task without questions/);
            assert.doesNotMatch(
              raw,
              /sealed fixture evidence|operator-fixture-answer/,
            );
          }
          const call = (id: string, name: string, args: object) => ({
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
          });
          let choice: object;
          if (turn === 0) {
            assert.equal(approvals, 1);
            assert.doesNotMatch(raw, /sealed fixture evidence/);
            choice = call("read-1", "read_snapshot", { index: 1 });
          } else if (turn === 1) {
            assert.match(raw, /sealed fixture evidence/);
            choice = call("question-1", "ask_operator", {
              question: "Which comparison should I use?",
            });
          } else if (turn === 2) {
            assert.ok(operatorAnswered);
            assert.match(raw, /operator-fixture-answer/);
            choice = {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Secondary result: checked.",
              },
            };
          } else if (turn === 3) {
            assert.equal(approvals, 2);
            choice = {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Triage result: checked.",
              },
            };
          } else if (turn === 4) {
            assert.equal(approvals, 5);
            assert.match(raw, /proposal_targets.*draft.txt/);
            assert.doesNotMatch(raw, /draft-probe/);
            choice = {
              finish_reason: "stop",
              message: { role: "assistant", content: patch },
            };
          } else if (turn === 5) {
            assert.equal(approvals, 6);
            assert.ok(sawExactReview);
            assert.ok(candidateId && raw.includes(candidateId));
            const user = checked(Content, body.messages.at(-1));
            assert.deepEqual(
              checked(ReviewInput, JSON.parse(user.content)).proposal,
              { id: candidateId, patch },
            );
            assert.ok(sawJsonConsent);
            choice = call("json-check-1", "check_snapshot_json", { index: 1 });
          } else if (turn === 6) {
            const receipt = checked(
              JsonReceipt,
              JSON.parse(checked(Content, body.messages.at(-1)).content),
            );
            assert.equal(
              receipt.input_digest,
              createHash("sha256").update(jsonEvidence).digest("hex"),
            );
            assert.equal(receipt.candidate_id, candidateId);
            choice = {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content:
                  "Text-only finding: JSON syntax valid; cannot verify apply.",
              },
            };
          } else if (turn === 7) {
            assert.equal(approvals, 7);
            assert.ok(sawDualConsent);
            choice = call("dual-read", "read_snapshot", { index: 1 });
          } else {
            assert.equal(turn, 8);
            assert.match(
              checked(Content, body.messages.at(-1)).content,
              /check-raw-fixture/,
            );
            choice = {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: "Explicit read permitted.",
              },
            };
          }
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ model: body.model, choices: [choice] }));
          return;
        }
        assert.equal(req.url, "/primary/chat/completions");
        assert.doesNotMatch(
          raw,
          /sealed fixture evidence|draft-probe|check-raw-fixture/,
        );
        assert.equal(
          req.headers.authorization,
          "Bearer primary-fixture-credential",
        );
        assert.deepEqual(
          body.tools?.map((tool) => tool.function.name),
          ["harmony_delegate"],
        );
        const turn = modelTurn++;
        const previous =
          turn === 0 ? "" : checked(Content, body.messages.at(-1)).content;
        let next: object | undefined;
        switch (turn) {
          case 0:
            next = {
              action: "start",
              agent: "reader",
              task: "Review the selected note",
              files: ["note.txt"],
            };
            break;
          case 1:
            activeJob = checked(Job, JSON.parse(previous)).job_id;
            assert.equal(JSON.parse(previous).next_action, "wait");
            next = { action: "wait", job_id: activeJob };
            break;
          case 2:
            assert.equal(
              checked(Job, JSON.parse(previous)).status,
              "awaiting_operator",
            );
            assert.equal(JSON.parse(previous).next_action, "resume");
            assert.equal(workerTurn, 2);
            assert.doesNotMatch(raw, /Which comparison/);
            next = { action: "resume", job_id: activeJob };
            break;
          case 3:
            assert.equal(checked(Job, JSON.parse(previous)).status, "ready");
            assert.equal(JSON.parse(previous).next_action, "wait");
            next = { action: "wait", job_id: activeJob };
            break;
          case 4:
            assert.match(previous, /Secondary result: checked/);
            next = {
              action: "start",
              agent: "triage",
              task: "Triage without files",
            };
            break;
          case 5:
            assert.doesNotMatch(raw, /Secondary result: checked/);
            next = {
              action: "wait",
              job_id: checked(Job, JSON.parse(previous)).job_id,
            };
            break;
          case 6:
            assert.match(previous, /Triage result: checked/);
            next = {
              action: "start",
              agent: "triage",
              task: "Acknowledge without running",
            };
            break;
          case 7:
            next = {
              action: "cancel",
              job_id: checked(Job, JSON.parse(previous)).job_id,
            };
            break;
          case 8:
            assert.equal(
              checked(Job, JSON.parse(previous)).status,
              "cancelled",
            );
            next = {
              action: "start",
              agent: "triage",
              task: "Out of profile",
              files: ["note.txt"],
            };
            break;
          case 9:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "blocked",
              task: "Primary policy denies this profile",
            };
            break;
          case 10:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "triage",
              task: "Revoke before wait",
            };
            break;
          case 11:
            activeJob = checked(Job, JSON.parse(previous)).job_id;
            next = { action: "wait", job_id: activeJob };
            break;
          case 12:
            assert.match(previous, /secondary operation refused/);
            next = { action: "wait", job_id: activeJob };
            break;
          case 13:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "implementer",
              task: "Denied by the primary",
              proposal_targets: ["other.txt"],
            };
            break;
          case 14:
            assert.match(previous, /secondary operation refused/);
            assert.equal(workerTurn, 4);
            next = {
              action: "start",
              agent: "implementer",
              task: "Propose a new note",
              proposal_targets: ["draft.txt"],
            };
            break;
          case 15:
            next = {
              action: "wait",
              job_id: checked(Job, JSON.parse(previous)).job_id,
            };
            break;
          case 16:
            candidateId = checked(Proposal, JSON.parse(previous)).candidate_id;
            next = {
              action: "start",
              agent: "reviewer",
              task: "Refuse an unknown proposal",
              candidate_id: "0".repeat(64),
            };
            break;
          case 17:
            assert.match(previous, /secondary operation refused/);
            assert.equal(workerTurn, 5);
            next = {
              action: "start",
              agent: "reviewer",
              task: "Review the exact proposal",
              candidate_id: candidateId,
              files: ["evidence.json"],
              json_check_snapshots: [1],
            };
            break;
          case 18:
            next = {
              action: "wait",
              job_id: checked(Job, JSON.parse(previous)).job_id,
            };
            break;
          case 19:
            assert.match(
              previous,
              /Untrusted textual review only; not a plan approval/,
            );
            assert.ok(candidateId && previous.includes(candidateId));
            assert.match(previous, /Review revision: [a-f0-9]{64}/);
            assert.match(previous, /Text-only finding/);
            assert.equal(workerTurn, 7);
            next = {
              action: "start",
              agent: "reviewer",
              task: "Rotate before review",
              candidate_id: candidateId,
            };
            break;
          case 20:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "reviewer",
              task: "Try the retired proposal",
              candidate_id: candidateId,
            };
            break;
          case 21:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "reviewer",
              task: "Denied check",
              files: ["blocked.json"],
              json_check_snapshots: [1],
            };
            break;
          case 22:
            assert.match(previous, /secondary operation refused/);
            assert.equal(workerTurn, 7);
            next = {
              action: "start",
              agent: "reviewer",
              task: "Allow reading and validating",
              files: ["evidence.json"],
              json_check_snapshots: [1],
              json_read_snapshots: [1],
            };
            break;
          case 23:
            next = {
              action: "wait",
              job_id: checked(Job, JSON.parse(previous)).job_id,
            };
            break;
          case 24:
            assert.match(previous, /Explicit read permitted/);
            assert.equal(workerTurn, 9);
            next = {
              action: "start",
              agent: "coordinator",
              task: "Primary role must not be delegated to",
            };
            break;
          case 25:
            assert.match(previous, /secondary operation refused/);
            next = {
              action: "start",
              agent: "wrong-route",
              task: "Refuse an incompatible configured route",
            };
            break;
          case 26:
            assert.match(previous, /secondary operation refused/);
            assert.equal(workerTurn, 9);
            break;
          default:
            assert.fail("Unexpected primary turn");
        }
        const frame = (delta: object, finish_reason: string | null): string =>
          "data: " +
          JSON.stringify({
            id: "primary",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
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
                      id: "delegation-" + turn,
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
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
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
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            HARMONY_READ_ROOT: project,
            HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
            HARMONY_WORKER_FIXTURE_BASE: origin + "/worker",
            HARMONY_SECONDARY_ENABLED: "1",
            HARMONY_SECONDARY_MODEL: "secondary",
            HARMONY_SECONDARY_PROFILES: JSON.stringify([
              { id: "reader", files: ["note.txt"], question: true },
              { id: "triage", files: [], question: false },
              { id: "blocked", files: [], question: false },
              { id: "coordinator", files: [], question: false },
              { id: "wrong-route", files: [], question: false },
              {
                id: "implementer",
                files: [],
                question: false,
                proposal_targets: ["draft.txt", "other.txt"],
              },
              {
                id: "reviewer",
                files: ["evidence.json", "blocked.json"],
                question: false,
                review: true,
                json_check: true,
              },
            ]),
            HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
            HARMONY_SECONDARY_TOKEN: "secondary-fixture-credential",
            HARMONY_PERMISSION_RULES: JSON.stringify({
              profile: "primary",
              profiles: {
                primary: [
                  { action: "subagent", resource: "reader", effect: "ask" },
                  { action: "delegate", resource: "triage", effect: "ask" },
                  {
                    action: "delegate",
                    resource: "coordinator",
                    effect: "ask",
                  },
                  {
                    action: "delegate",
                    resource: "wrong-route",
                    effect: "ask",
                  },
                  {
                    action: "delegate",
                    resource: "implementer",
                    effect: "ask",
                  },
                  { action: "delegate", resource: "reviewer", effect: "ask" },
                  {
                    action: "delegate.propose",
                    resource: "src/draft.txt",
                    effect: "ask",
                  },
                  {
                    action: "delegate.review",
                    resource: "reviewer",
                    effect: "ask",
                  },
                  {
                    action: "delegate.check",
                    resource: "json.syntax:src/evidence.json",
                    effect: "ask",
                  },
                  {
                    action: "read",
                    resource: "src/evidence.json",
                    effect: "allow",
                  },
                  {
                    action: "read",
                    resource: "src/blocked.json",
                    effect: "allow",
                  },
                  {
                    action: "patch.syntax",
                    resource: "patch",
                    effect: "allow",
                  },
                  { action: "read", resource: "src", effect: "allow" },
                  { action: "read", resource: "src/note.txt", effect: "allow" },
                  { action: "question", resource: "operator", effect: "ask" },
                ],
              },
            }),
          },
        },
      );
      const closed = once(child, "close");
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const lines = createInterface({ input: child.stdout });
      const send = (event: object): boolean =>
        child.stdin.write(JSON.stringify(event) + "\n");
      try {
        send({
          type: "prompt",
          id: "test",
          message: "primary-history-marker: run the offline fixture.",
        });
        let done = false;
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (!event) continue;
          if (event.type === "agent_settled") {
            done = true;
            break;
          }
          if (event.type !== "extension_ui_request" || !event.id) continue;
          if (event.method === "select") {
            const option = event.options?.at(-1);
            assert.ok(
              option === "Next page" || option === "Approve this delegation",
            );
            if (line.includes("worker-fixture/precise")) {
              assert.equal(workerTurn, 0);
              assert.match(line, /Maximum model calls: 3/);
              assert.match(line, /Temperature: 0/);
              sawTunedConsent = true;
            }
            if (line.includes("sealed fixture evidence")) {
              assert.equal(approvals, 0);
              assert.equal(workerTurn, 0);
              reviewedSnapshot = true;
            }
            if (line.includes("draft-probe")) {
              assert.equal(workerTurn, 5);
              sawExactReview = true;
            }
            if (line.includes("JSON validation only (no text disclosure)")) {
              assert.equal(workerTurn, 5);
              sawJsonConsent = true;
            }
            if (line.includes("Allow reading and JSON validation")) {
              assert.equal(workerTurn, 7);
              sawDualConsent = true;
            }
            if (option === "Approve this delegation") {
              if (approvals === 0) assert.ok(reviewedSnapshot);
              approvals++;
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: option,
            });
          } else if (event.method === "input") {
            assert.equal(workerTurn, 2);
            assert.match(
              line,
              /Fixture reader.*reader.*\/worker\/chat\/completions.*precise/,
            );
            assert.doesNotMatch(line, /secondary-fixture-credential/);
            operatorAnswered = true;
            send({
              type: "extension_ui_response",
              id: event.id,
              value: "operator-fixture-answer",
            });
          }
        }
        if (failure) throw failure;
        assert.ok(done);
        assert.equal(modelTurn, 27);
        assert.equal(approvals, 7);
        assert.deepEqual((await readdir(cwd)).sort(), [
          "blocked.json",
          "evidence.json",
          "note.txt",
        ]);
        assert.equal(
          await readFile(join(cwd, "note.txt"), "utf8"),
          "sealed fixture evidence",
        );
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
    } finally {
      provider.close();
      provider.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
