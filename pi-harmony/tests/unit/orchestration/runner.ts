import assert from "node:assert/strict";
import { test } from "bun:test";
import { childReportRunner } from "../../../src/agents/coordination/runner.ts";
import { sealAssignment } from "../../../src/agents/coordination/assignment.ts";

test("child runner starts a fresh tool-free request to its exact dedicated route", async () => {
  const profile = {
    id: "child",
    revision: "one",
    instructions: "Extract the key fact.",
    url: "http://127.0.0.1:1234/v1/chat/completions",
    model: "child-model",
    bearer: "synthetic-key",
  };
  let sent = 0;
  const runner = childReportRunner(
    profile,
    async (endpoint, messages, _signal, tools) => {
      sent++;
      assert.equal(endpoint.model, profile.model);
      assert.deepEqual(tools, { read: false, question: false });
      assert.deepEqual(
        messages.map((message) => message.role),
        ["system", "user"],
      );
      assert.match(JSON.stringify(messages), /approved snapshot/);
      assert.doesNotMatch(
        JSON.stringify(messages),
        /synthetic-key|parent-session|owner-route|bytes-hash/,
      );
      return { kind: "answer", text: "Result" };
    },
  );
  const owner = {
    session: "parent-session",
    branch: "parent-branch",
    recipient: "owner-route",
    workspaceRevision: "root:one",
    authorityRevision: "policy:one",
  };
  const assignment = sealAssignment({
    child: "child",
    profileRevision: "one",
    recipient: runner.recipient,
    task: "Summarize",
    inputs: [
      {
        resource: "notes.txt",
        text: "approved snapshot",
        revision: "bytes-hash",
      },
    ],
  });
  const signal = new AbortController().signal;
  await assert.rejects(
    () =>
      runner.run(
        {
          id: "attempt",
          owner,
          assignment: { ...assignment, recipient: "wrong-route" },
        },
        signal,
      ),
    /no longer matches/,
  );
  assert.equal(sent, 0);
  assert.equal(
    await runner.run({ id: "attempt", owner, assignment }, signal),
    "Result",
  );
  assert.equal(sent, 1);
});

test("the configured child grammar checker revalidates before parsing or sending its receipt", async () => {
  const profile = {
    id: "child",
    revision: "one",
    instructions: "Inspect the grammar.",
    url: "http://127.0.0.1:1234/v1/chat/completions",
    model: "child-model",
  };
  const owner = {
    session: "s",
    branch: "b",
    workspaceRevision: "w",
    authorityRevision: "p",
    recipient: "root",
  };
  const call = {
    id: "syntax",
    type: "function" as const,
    function: {
      name: "harmony_check_patch_syntax" as const,
      arguments: JSON.stringify({ patchText: "*** Begin Patch" }),
    },
  };
  for (const stage of [
    "after-request",
    "after-check",
    "after-report",
    "cancelled",
  ] as const) {
    let checks = 0;
    let sent = 0;
    const abort = new AbortController();
    const runner = childReportRunner(
      profile,
      async (_endpoint, _messages, _signal, tools) => {
        sent++;
        if (sent === 2) {
          assert.equal(stage, "after-report");
          assert.equal(tools.patchSyntax, undefined);
          return { kind: "answer", text: "Synthetic report." };
        }
        assert.equal(tools.patchSyntax, true);
        if (stage === "cancelled") abort.abort();
        return { kind: "patch-syntax", call, patchText: "*** Begin Patch" };
      },
      undefined,
      undefined,
      {
        async verify() {
          return stage === "after-request"
            ? sent === 0
            : stage === "after-report"
              ? sent < 2
              : checks === 0;
        },
        async check() {
          checks++;
          return { status: "invalid_patch", line: 1 };
        },
      },
    );
    const assignment = sealAssignment({
      child: "child",
      profileRevision: "one",
      recipient: runner.recipient,
      task: "Check grammar.",
      inputs: [],
    });
    await assert.rejects(
      runner.run({ id: "attempt", owner, assignment }, abort.signal),
      /revoked|abort/i,
    );
    assert.equal(sent, stage === "after-report" ? 2 : 1);
    assert.equal(
      checks,
      stage === "after-check" || stage === "after-report" ? 1 : 0,
    );
  }
});
