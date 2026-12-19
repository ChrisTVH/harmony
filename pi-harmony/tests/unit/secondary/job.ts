import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScratchStore } from "../../../src/scratch/store.ts";
import {
  parseAgentDefinition,
  requireSecondary,
} from "../../../src/agents/definitions/definition.ts";
import {
  secondaryEndpoint,
  secondarySelection,
  selectSecondary,
} from "../../../src/agents/delegation/config.ts";
import { assignedKnowledge } from "../../../src/agents/delegation/knowledge.ts";
import { SecondaryJob } from "../../../src/agents/delegation/job.ts";
import {
  parseReply,
  type ToolCall,
} from "../../../src/agents/delegation/provider.ts";

import {
  reviewedLiveRead,
  verifyLiveReadReceipts,
} from "../../../src/agents/delegation/live-read.ts";
import { HarmonyError } from "../../../src/transport/frame.ts";

import { parseSecondaryInput } from "../../../src/agents/delegation/tool-contract.ts";

const definition = requireSecondary(
  parseAgentDefinition(
    "reader",
    "---\nrole: secondary\nname: Reviewer\ndescription: Review approved evidence.\n---\nReview evidence.",
  ),
);
const endpoint = secondaryEndpoint({
  HARMONY_SECONDARY_ENDPOINT: "http://127.0.0.1:1234/v1/chat/completions",
  HARMONY_SECONDARY_MODEL: "fixture",
});
const owner = {
  manager: {},
  cwd: "/fixture",
  model: {
    api: "openai-completions",
    provider: "fixture",
    id: "primary",
    baseUrl: "http://127.0.0.1:1",
  },
};
const make = (mayAsk = true) =>
  new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Review the note",
    [{ path: "public.txt", text: "fixture snapshot" }],
    mayAsk,
  );

test("secondary accepts only a dedicated endpoint, Markdown profile and fixed operations", () => {
  assert.throws(() =>
    secondaryEndpoint({
      HARMONY_SECONDARY_ENDPOINT: "http://example.org/v1/chat/completions",
      HARMONY_SECONDARY_MODEL: "fixture",
    }),
  );
  assert.throws(() =>
    secondaryEndpoint({
      HARMONY_SECONDARY_ENDPOINT:
        "https://worker.example/v1/chat/completions?token=sample",
      HARMONY_SECONDARY_MODEL: "fixture",
    }),
  );
  assert.throws(() =>
    parseAgentDefinition(
      "../outside",
      "---\nrole: secondary\nname: Reviewer\n---\nReview.",
    ),
  );
  assert.throws(() =>
    parseReply({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "wrong",
                type: "function",
                function: { name: "write", arguments: "{}" },
              },
            ],
          },
        },
      ],
    }),
  );
});

test("secondary Questions accepts only the worker name and one visible free-text prompt", () => {
  const parse = (name: string, args: object) =>
    parseReply({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "fixture",
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
        },
      ],
    });
  assert.equal(
    parse("ask_operator", { question: "Which item?" }).kind,
    "question",
  );
  assert.throws(
    () => parse("harmony_ask_question", { question: "Which item?" }),
    /Invalid secondary model response/u,
  );
  for (const args of [
    { question: "Which item?", options: ["A", "B"] },
    { questions: [{ question: "Which item?" }] },
    { question: "   " },
    { question: "Which\u202E item?" },
    { question: "x".repeat(401) },
  ])
    assert.throws(
      () => parse("ask_operator", args),
      /Invalid secondary tool arguments/u,
    );
});

test("secondary pauses for an answer and releases captured input when it completes", async () => {
  const job = make();
  const token = new AbortController();
  const question: ToolCall = {
    id: "q",
    type: "function",
    function: { name: "ask_operator", arguments: '{"question":"Which case?"}' },
  };
  assert.equal(
    (
      await job.wait(token.signal, async () => ({
        kind: "question",
        call: question,
        question: "Which case?",
      }))
    ).kind,
    "awaiting_operator",
  );
  assert.equal(job.question(), "Which case?");
  await job.wait(token.signal, async () => {
    assert.fail("a paused job cannot call a provider");
  });
  job.resume("The public case");
  assert.deepEqual(
    await job.wait(token.signal, async (_endpoint, messages) => {
      assert.match(JSON.stringify(messages), /The public case/);
      return { kind: "answer", text: "Verified" };
    }),
    { kind: "completed", text: "Verified" },
  );
  await assert.rejects(job.wait(token.signal), /not available/);
});

test("cancelling a running secondary aborts its request and discards late results", async () => {
  const job = make();
  const started = Promise.withResolvers<void>();
  const finished = job.wait(
    new AbortController().signal,
    async (_endpoint, _messages, signal) => {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return { kind: "answer", text: "late" };
    },
  );
  const denial = assert.rejects(finished, /cancelled/);
  await started.promise;
  job.close();
  await denial;
});

test("secondary cannot read a snapshot index that the operator did not approve", async () => {
  const job = make();
  const call: ToolCall = {
    id: "r",
    type: "function",
    function: { name: "read_snapshot", arguments: '{"index":2}' },
  };
  await assert.rejects(
    job.wait(new AbortController().signal, async () => ({
      kind: "read",
      index: 2,
      call,
    })),
    /without a usable answer/,
  );
});

test("selectable profiles keep file and question permissions independent of agent instructions", () => {
  const raw = JSON.stringify([
    { id: "reviewer", files: ["src/main.rs"], question: true },
    { id: "triage", files: [], question: false },
  ]);
  const selection = secondarySelection(raw);
  assert.ok(selection);
  assert.deepEqual(selectSecondary(selection, "reviewer", ["src/main.rs"]), {
    id: "reviewer",
    question: true,
  });
  assert.deepEqual(selectSecondary(selection, "triage", []), {
    id: "triage",
    question: false,
  });
  assert.throws(() => selectSecondary(selection, "triage", ["src/main.rs"]));
  assert.throws(() =>
    selectSecondary(selection, "reviewer", ["src/./main.rs"]),
  );
  assert.throws(() => selectSecondary(selection, "unconfigured", []));
  assert.throws(() => selectSecondary(selection, undefined, []));
  assert.equal(secondarySelection(undefined), undefined);
  for (const malformed of [
    "[",
    "[]",
    '[{"id":"triage","files":["../private"],"question":false}]',
    '[{"id":"triage","files":[],"question":false,"write":true}]',
    '[{"id":"triage","files":[],"question":false},{"id":"triage","files":[],"question":true}]',
  ])
    assert.equal(secondarySelection(malformed), undefined);
});

test("secondary refuses a question from a provider when the profile disallows it", async () => {
  const job = make(false);
  const call: ToolCall = {
    id: "q",
    type: "function",
    function: { name: "ask_operator", arguments: '{"question":"Which case?"}' },
  };
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, _messages, _signal, available) => {
        assert.deepEqual(available, { read: true, question: false });
        return { kind: "question", call, question: "Which case?" };
      },
    ),
    /without a usable answer/,
  );
  assert.throws(() => job.question(), /not waiting/);
});

test("revocation between provider replies closes the job before additional disclosure", async () => {
  const job = make();
  const signal = new AbortController().signal;
  const call: ToolCall = {
    id: "r",
    type: "function",
    function: { name: "read_snapshot", arguments: '{"index":1}' },
  };
  let calls = 0;
  let revoked = false;
  await assert.rejects(
    job.wait(
      signal,
      async (_endpoint, messages) => {
        calls++;
        assert.doesNotMatch(JSON.stringify(messages), /fixture snapshot/);
        revoked = true;
        return { kind: "read", index: 1, call };
      },
      () => {
        if (revoked) throw new Error("Revoked");
      },
    ),
    /without a usable answer/,
  );
  assert.equal(calls, 1);
  await assert.rejects(job.wait(signal), /not available/);
});

test("a JSON check cannot touch an unapproved snapshot index", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Check a snapshot",
    [
      { path: "public.txt", text: "{}" },
      { path: "other.txt", text: "{}" },
    ],
    false,
    { kind: "analysis" },
    undefined,
    [1],
  );
  const call: ToolCall = {
    id: "json",
    type: "function",
    function: { name: "check_snapshot_json", arguments: '{"index":2}' },
  };
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, _messages, _signal, available) => {
        assert.equal(available.jsonCheck, true);
        return { kind: "json-check", index: 2, call };
      },
      undefined,
      async () => assert.fail("an unapproved index cannot reach the checker"),
    ),
    /without a usable answer/,
  );
});

test("revocation after JSON validation withholds the receipt from the worker", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Check a snapshot",
    [{ path: "public.txt", text: "{}" }],
    false,
    { kind: "analysis" },
    undefined,
    [1],
  );
  const call: ToolCall = {
    id: "json",
    type: "function",
    function: { name: "check_snapshot_json", arguments: '{"index":1}' },
  };
  let revoked = false;
  let turns = 0;
  const signal = new AbortController().signal;
  await assert.rejects(
    job.wait(
      signal,
      async () => {
        turns++;
        return { kind: "json-check", index: 1, call };
      },
      () => {
        if (revoked) throw new Error("Revoked");
      },
      async (index, file) => {
        assert.equal(index, 1);
        assert.equal(file.text, "{}");
        revoked = true;
        return {
          check: "json.syntax",
          version: 1,
          index,
          input_digest: "fixture",
          result: { status: "valid" },
        };
      },
    ),
    /without a usable answer/,
  );
  assert.equal(turns, 1);
  await assert.rejects(job.wait(signal), /not available/);
});

test("JSON-only evidence cannot be read even when other snapshots are readable", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Use the authorized check",
    [
      {
        path: "private.json",
        text: '{"marker":"local-only"}',
        disclose: false,
      },
      { path: "public.txt", text: "readable" },
    ],
    false,
    { kind: "analysis" },
    undefined,
    [1],
  );
  const call: ToolCall = {
    id: "read",
    type: "function",
    function: { name: "read_snapshot", arguments: '{"index":1}' },
  };
  let calls = 0;
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, messages, _signal, available) => {
        calls++;
        assert.equal(available.read, true);
        assert.equal(available.jsonCheck, true);
        assert.doesNotMatch(JSON.stringify(messages), /local-only/);
        return { kind: "read", index: 1, call };
      },
      undefined,
      async () => assert.fail("read cannot invoke a validation"),
    ),
    /without a usable answer/,
  );
  assert.equal(calls, 1);
});

test("the last model turn exposes no tools and never starts a JSON check", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Finish within budget",
    [{ path: "public.json", text: "{}" }],
    true,
    { kind: "analysis" },
    undefined,
    [1],
  );
  let calls = 0;
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, _messages, _signal, available) => {
        calls++;
        const last = calls === 6;
        assert.deepEqual(
          available,
          last
            ? { read: false, question: false }
            : { read: true, question: true, jsonCheck: true },
        );
        const call: ToolCall = {
          id: "turn-" + calls,
          type: "function",
          function: {
            name: last ? "check_snapshot_json" : "read_snapshot",
            arguments: '{"index":1}',
          },
        };
        return { kind: last ? "json-check" : "read", index: 1, call };
      },
      undefined,
      async () => assert.fail("no check may run without a continuation turn"),
    ),
    /without a usable answer/,
  );
  assert.equal(calls, 6);
});

test("a secondary configured for one step receives a final-only request and cannot run a requested tool", async () => {
  assert.throws(
    () =>
      new SecondaryJob(
        "fixture",
        owner,
        endpoint,
        definition,
        "Out of budget",
        [],
        false,
        undefined,
        undefined,
        [],
        undefined,
        { maxSteps: 7 },
      ),
    /one and six/,
  );
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Return a final answer",
    [{ path: "public.txt", text: "fixture evidence" }],
    true,
    { kind: "analysis" },
    undefined,
    [],
    undefined,
    { maxSteps: 1 },
  );
  let calls = 0;
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, _messages, _signal, available) => {
        calls++;
        assert.deepEqual(available, { read: false, question: false });
        return {
          kind: "read",
          index: 1,
          call: {
            id: "last",
            type: "function",
            function: { name: "read_snapshot", arguments: '{"index":1}' },
          },
        };
      },
    ),
    /without a usable answer/,
  );
  assert.equal(calls, 1);
});

const launch = {
  binary: "/fixture/harmony",
  home: "/fixture/home",
  root: "/fixture",
  rules: "{}",
};
const workspace = {
  cwd: "/fixture",
  root: "/fixture",
  cwd_identity: ["1", "2"] as [string, string],
  root_identity: ["1", "2"] as [string, string],
};
const permit = {
  async check() {
    return "allow" as const;
  },
  async verify() {},
};
const readId = "note:assigned";
const revision = "1".repeat(32);
const nextRevision = "2".repeat(32);
const testCall = (
  id: string,
  name: ToolCall["function"]["name"],
  args: object,
): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

test("a changed live record is not sent to the worker after local capture", async () => {
  let reads = 0,
    providerCalls = 0;
  const knowledge = assignedKnowledge(
    { read: [readId] },
    launch,
    workspace,
    definition,
    permit,
    async () => ({
      summary: {
        id: "assigned",
        revision: reads++ === 0 ? revision : nextRevision,
        title: "Fixture",
      },
      body: "private snapshot marker",
    }),
  );
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Read the note",
    [],
    false,
    undefined,
    workspace,
    [],
    undefined,
    undefined,
    knowledge,
  );
  const args = { resource: readId };
  await assert.rejects(
    job.wait(new AbortController().signal, async (_endpoint, messages) => {
      providerCalls++;
      assert.doesNotMatch(JSON.stringify(messages), /private snapshot marker/);
      return {
        kind: "knowledge-read",
        call: testCall("read", "read_project_knowledge", args),
        args,
      };
    }),
    /without a usable answer/,
  );
  assert.equal(providerCalls, 1);
  assert.equal(reads, 2);
});

test("bounded partial edits preserve the rest of a long document", async () => {
  const body =
    "leading ".repeat(300) + "\nunique-line\n" + "trailing ".repeat(300);
  let saved: unknown;
  const knowledge = assignedKnowledge(
    { read: [readId], write: [readId] },
    launch,
    workspace,
    definition,
    permit,
    async (_launch, _scope, _tool, params) => {
      if (params.action === "show")
        return {
          summary: { id: "assigned", revision, title: "Roadmap" },
          body,
        };
      saved = params;
      return { revision: nextRevision };
    },
  );
  const signal = new AbortController().signal;
  await knowledge.execute(
    { kind: "knowledge-read", args: { resource: readId } },
    signal,
  );
  const unsafeReplacement = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: {
        resource: readId,
        expected: revision,
        draft: { title: "Roadmap", body: "changed-line" },
      },
    },
    signal,
  );
  assert.equal(
    "status" in unsafeReplacement && unsafeReplacement.status,
    "read_required",
  );
  assert.equal(saved, undefined);
  for (let offset = 512; offset < body.length; offset += 512) {
    await knowledge.execute(
      { kind: "knowledge-read", args: { resource: readId, offset } },
      signal,
    );
  }
  const oversizedReplacement = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: {
        resource: readId,
        expected: revision,
        draft: { title: "Roadmap", body: "changed-line" },
      },
    },
    signal,
  );
  assert.equal(
    "status" in oversizedReplacement && oversizedReplacement.status,
    "partial_edit_required",
  );
  const edited = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: {
        resource: readId,
        expected: revision,
        changes: { replace: { before: "unique-line", after: "changed-line" } },
      },
    },
    signal,
  );
  assert.equal("status" in edited && edited.status, "written");
  assert.deepEqual(saved, {
    action: "edit",
    id: "assigned",
    expected: revision,
    draft: {
      title: "Roadmap",
      body: body.replace("unique-line", "changed-line"),
    },
  });
});

for (const succeeds of [true, false])
  test(`interrupted write retains ${succeeds ? "the receipt" : "unknown outcome"}`, async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const signal = new AbortController();
    let providerCalls = 0;
    const knowledge = assignedKnowledge(
      { read: [readId], write: [readId] },
      launch,
      workspace,
      definition,
      permit,
      async () => {
        started.resolve();
        await finish.promise;
        if (!succeeds) throw new Error("No backend receipt");
        return { revision };
      },
    );
    const job = new SecondaryJob(
      "fixture",
      owner,
      endpoint,
      definition,
      "Create a note",
      [],
      false,
      undefined,
      workspace,
      [],
      undefined,
      undefined,
      knowledge,
    );
    const args = {
      resource: readId,
      draft: { title: "Fixture", body: "Keep this result" },
    };
    const work = job.wait(signal.signal, async () => {
      providerCalls++;
      return {
        kind: "knowledge-write",
        call: testCall("write", "write_project_knowledge", args),
        args,
      };
    });
    const rejected = assert.rejects(work, /cancelled/);
    await started.promise;
    signal.abort();
    finish.resolve();
    await rejected;
    assert.equal(providerCalls, 1);
    assert.deepEqual(
      job.writeEffects(),
      succeeds
        ? { written: 1, uncertain: 0, records: [`${readId} @ ${revision}`] }
        : { written: 0, uncertain: 1, records: [`${readId} (unconfirmed)`] },
    );
  });

test("a completed report is withheld if its Knowledge source is archived before delivery", async () => {
  let archived = false;
  const knowledge = assignedKnowledge(
    { read: [readId] },
    launch,
    workspace,
    definition,
    permit,
    async (_launch, _scope, tool) => {
      if (tool === "evidence") return { verified: true };
      if (archived) throw new Error("Not active");
      return {
        summary: { id: "assigned", revision, title: "Fixture" },
        body: "approved source text",
      };
    },
  );
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Read the note",
    [],
    false,
    undefined,
    workspace,
    [],
    undefined,
    undefined,
    knowledge,
  );
  const signal = new AbortController().signal;
  let providerCalls = 0;
  const args = { resource: readId };
  await job.wait(signal, async () =>
    ++providerCalls === 1
      ? {
          kind: "knowledge-read",
          call: testCall("read", "read_project_knowledge", args),
          args,
        }
      : { kind: "answer", text: "Analysis of the source." },
  );
  await job.verifyKnowledgeDelivery(signal);
  archived = true;
  await assert.rejects(
    job.verifyKnowledgeDelivery(signal),
    /changed before delivery/,
  );
});

test("an assignment can pin only distinct records in its approved read set", () => {
  const fake = async () => ({
    summary: { id: "assigned", revision, title: "Fixture" },
    body: "fixture body",
  });
  assert.throws(
    () =>
      assignedKnowledge(
        { read: [readId], revisions: [{ resource: "note:other", revision }] },
        launch,
        workspace,
        definition,
        permit,
        fake,
      ),
    /distinct assigned read records/,
  );
  assert.throws(
    () =>
      assignedKnowledge(
        {
          read: [readId],
          revisions: [
            { resource: readId, revision },
            { resource: readId, revision },
          ],
        },
        launch,
        workspace,
        definition,
        permit,
        fake,
      ),
    /distinct assigned read records/,
  );
});

test("pinned records cannot be reported or modified before an actual latest read", async () => {
  const knowledge = assignedKnowledge(
    {
      read: [readId],
      write: [readId],
      revisions: [{ resource: readId, revision }],
    },
    launch,
    workspace,
    definition,
    permit,
    async () => ({
      summary: { id: "assigned", revision, title: "Fixture" },
      body: "fixture body",
    }),
  );
  const signal = new AbortController().signal;
  await knowledge.verifyPins(signal);
  assert.equal(
    knowledge.hasUnreadPins(),
    true,
    "host validation is not the worker reading the record",
  );
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Read the note",
    [],
    false,
    undefined,
    workspace,
    [],
    undefined,
    undefined,
    knowledge,
  );
  await assert.rejects(
    job.wait(signal, async (_endpoint, _messages, _signal, available) => {
      assert.equal(available.knowledgeRead, true);
      assert.equal(available.knowledgeWrite, undefined);
      return { kind: "answer", text: "I did not read the assigned revision." };
    }),
    /without a usable answer/,
  );
  assert.equal(job.knowledgeHandoff(), undefined);
  const refused = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: {
        resource: readId,
        expected: revision,
        changes: { title: "New title" },
      },
    },
    signal,
  );
  assert.equal("status" in refused && refused.status, "read_required");
});

test("revision pins reject stale input and track verified changes by the assigned worker", async () => {
  let live = revision,
    edits = 0;
  const body = "private fixture body";
  const knowledge = assignedKnowledge(
    {
      read: [readId],
      write: [readId],
      revisions: [{ resource: readId, revision }],
    },
    launch,
    workspace,
    definition,
    permit,
    async (request, _scope, _tool, params) => {
      if (params.action === "show") {
        assert.equal(request.delegation?.revisions, undefined);
        return {
          summary: { id: "assigned", revision: live, title: "Fixture" },
          body,
        };
      }
      assert.deepEqual(request.delegation?.revisions, [
        { resource: readId, revision: live },
      ]);
      edits++;
      live = nextRevision;
      return { revision: nextRevision };
    },
  );
  const signal = new AbortController().signal;
  live = nextRevision;
  await assert.rejects(
    knowledge.verifyPins(signal),
    /assigned Knowledge revision changed/,
  );
  assert.deepEqual(
    await knowledge.execute(
      { kind: "knowledge-read", args: { resource: readId } },
      signal,
    ),
    { status: "stale_read" },
  );
  assert.equal(knowledge.hasUnreadPins(), true);
  live = revision;
  await knowledge.execute(
    { kind: "knowledge-read", args: { resource: readId } },
    signal,
  );
  const create = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: { resource: readId, draft: { title: "Fixture", body } },
    },
    signal,
  );
  assert.equal("status" in create && create.status, "read_required");
  assert.equal(edits, 0);
  const edit = await knowledge.execute(
    {
      kind: "knowledge-write",
      args: {
        resource: readId,
        expected: revision,
        changes: { append: "verified" },
      },
    },
    signal,
  );
  assert.deepEqual(edit, {
    status: "written",
    resource: readId,
    revision: nextRevision,
  });
  await knowledge.verifyPins(signal);
  assert.equal(edits, 1);
  live = revision;
  await assert.rejects(
    knowledge.verifyPins(signal),
    /assigned Knowledge revision changed/,
  );
});

test("a worker cannot receive a mismatched Knowledge record or plan view", async () => {
  const plan = "plan:assigned";
  let valid = false;
  const knowledge = assignedKnowledge(
    { read: [readId, plan] },
    launch,
    workspace,
    definition,
    permit,
    async (_launch, _scope, tool) => ({
      summary: {
        id: valid ? "assigned" : "another-record",
        revision,
        title: "Private marker",
      },
      ...(tool === "plan"
        ? {
            version: "approved",
            document_revision: revision,
            draft: { title: "Fixture", body: "Wrong view" },
          }
        : { body: "Wrong record" }),
    }),
  );
  const signal = new AbortController().signal;
  const brief = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: readId } },
    signal,
  );
  assert.equal("status" in brief && brief.status, "unavailable");
  valid = true;
  const wrongView = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: plan, version: "latest" } },
    signal,
  );
  assert.equal("status" in wrongView && wrongView.status, "unavailable");
  const approved = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: plan, version: "approved" } },
    signal,
  );
  assert.equal("kind" in approved && approved.version, "approved");
});

test("saved child Knowledge accepts only the pinned latest plan document", async () => {
  const plan = "plan:assigned";
  const input = { read: [plan], revisions: [{ resource: plan, revision }] };
  let document = revision;
  let opens = 0;
  const knowledge = assignedKnowledge(
    input,
    launch,
    workspace,
    definition,
    permit,
    async () => {
      opens++;
      return {
        summary: { id: "assigned", revision, title: "Fixture" },
        version: "latest",
        document_revision: document,
        draft: { title: "Fixture", body: "Pinned plan text" },
      };
    },
    { savedChild: true },
  );
  const signal = new AbortController().signal;
  const approved = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: plan, version: "approved" } },
    signal,
  );
  assert.deepEqual(approved, { status: "invalid_version" });
  assert.equal(
    opens,
    0,
    "Alternate plan views must not be opened by this grant.",
  );
  await knowledge.verifyPins(signal);
  const latest = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: plan, version: "latest" } },
    signal,
  );
  assert.ok("kind" in latest);
  document = "f".repeat(32);
  await assert.rejects(knowledge.verifyPins(signal), /document view/);
  const changed = await knowledge.execute(
    { kind: "knowledge-read", args: { resource: plan } },
    signal,
  );
  assert.ok("status" in changed && changed.status === "unavailable");
  for (const unsafe of [{ read: [plan] }, { ...input, write: [plan] }]) {
    assert.throws(
      () =>
        assignedKnowledge(
          unsafe,
          launch,
          workspace,
          definition,
          permit,
          undefined,
          { savedChild: true },
        ),
      /pinned revision for every assigned record, without writes/,
    );
  }
});

test("a report requires one batch receipt for all reads and the approved baseline", async () => {
  const plan = "plan:assigned";
  const baseline = "a".repeat(32);
  let verified = false;
  const batches: unknown[] = [];
  const knowledge = assignedKnowledge(
    { read: [readId, plan], revisions: [{ resource: readId, revision }] },
    launch,
    workspace,
    definition,
    permit,
    async (_launch, _scope, tool, params) => {
      if (tool === "evidence") {
        batches.push(params);
        return { verified };
      }
      return {
        summary: { id: "assigned", revision, title: "Fixture" },
        ...(tool === "plan"
          ? {
              version: "approved",
              document_revision: baseline,
              draft: { title: "P", body: "prior baseline" },
            }
          : { body: "note body" }),
      };
    },
  );
  const job = new SecondaryJob(
    "snapshot",
    owner,
    endpoint,
    definition,
    "Read both records",
    [],
    false,
    undefined,
    workspace,
    [],
    undefined,
    undefined,
    knowledge,
  );
  const signal = new AbortController().signal;
  const reads = [
    { resource: readId },
    { resource: plan, version: "approved" as const },
  ];
  let turn = 0;
  await job.wait(signal, async () => {
    const args = reads[turn++];
    return args
      ? {
          kind: "knowledge-read",
          call: testCall(String(turn), "read_project_knowledge", args),
          args,
        }
      : { kind: "answer", text: "Both checked." };
  });
  await assert.rejects(
    job.verifyKnowledgeDelivery(signal),
    /snapshot could not be verified/,
  );
  assert.equal(batches.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(batches[0])), {
    action: "verify",
    checks: [
      { resource: readId, revision },
      { resource: plan, revision, approved_revision: baseline },
    ],
  });
  verified = true;
  await job.verifyKnowledgeDelivery(signal);
  assert.equal(batches.length, 2);
});

test("secondary scratch isolates jobs and primary, survives a question, and closes on cancel or completion", async () => {
  const home = await mkdtemp(join(tmpdir(), "harmony-job-scratch-"));
  const root = join(home, "scratch");
  const primary = new ScratchStore(root),
    left = new ScratchStore(root),
    right = new ScratchStore(root);
  const path = "/tmp/harmony/work.txt";
  const jobFor = (id: string, area: ScratchStore) =>
    new SecondaryJob(
      id,
      owner,
      endpoint,
      definition,
      "Think in private",
      [],
      true,
      { kind: "analysis" },
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      area,
    );
  const a = jobFor("a", left),
    b = jobFor("b", right);
  const token = new AbortController();
  const call = (id: string, action: "write" | "read", text?: string) => {
    const args = { action, path, ...(text !== undefined ? { text } : {}) };
    return {
      kind: "scratch" as const,
      args,
      call: {
        id,
        type: "function" as const,
        function: {
          name: "scratch_files" as const,
          arguments: JSON.stringify(args),
        },
      },
    };
  };
  try {
    await primary.write(path, "primary private bytes");
    let turn = 0;
    const paused = await a.wait(
      token.signal,
      async (_endpoint, messages, _signal, tools) => {
        assert.equal(tools.scratch, true);
        assert.doesNotMatch(JSON.stringify(messages), /primary private bytes/);
        if (++turn === 1)
          return call("write", "write", "secondary A private bytes");
        return {
          kind: "question",
          question: "Continue?",
          call: {
            id: "q",
            type: "function",
            function: {
              name: "ask_operator",
              arguments: '{"question":"Continue?"}',
            },
          },
        };
      },
    );
    assert.equal(paused.kind, "awaiting_operator");
    let siblingTurn = 0;
    await b.wait(token.signal, async (_endpoint, messages) => {
      assert.doesNotMatch(
        JSON.stringify(messages),
        /primary private bytes|secondary A private bytes/,
      );
      if (++siblingTurn === 1) return call("b-read", "read");
      assert.match(JSON.stringify(messages.at(-1)), /Scratch file not found/);
      return { kind: "answer", text: "Done" };
    });
    await assert.rejects(right.read(path), /closed/);
    a.resume("Yes");
    turn = 0;
    const started = Promise.withResolvers<void>();
    const running = a.wait(
      token.signal,
      async (_endpoint, messages, signal) => {
        if (++turn === 1) return call("a-read", "read");
        assert.match(
          JSON.stringify(messages.at(-1)),
          /secondary A private bytes/,
        );
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return { kind: "answer", text: "Late" };
      },
    );
    const rejected = assert.rejects(running, /cancelled/);
    await started.promise;
    await a.close();
    await rejected;
    await assert.rejects(left.read(path), /closed/);
    assert.equal(await primary.read(path), "primary private bytes");
    assert.deepEqual(await readdir(root), []);
  } finally {
    await Promise.all([a.close(), b.close(), primary.close()]);
    await rm(home, { recursive: true, force: true });
  }
});

test("direct secondary prompts are plain user messages with a separate prior child exchange", async () => {
  const prompt = "Review this change.\nReturn a short finding.";
  assert.deepEqual(
    parseSecondaryInput({ action: "start", agent: "reader", prompt }),
    {
      action: "start",
      agent: "reader",
      prompt,
      task: prompt,
    },
  );
  for (const bad of [
    { prompt, task: prompt },
    { prompt, files: [] },
    { task: prompt, session_title: "Old" },
    { task: prompt, session_id: "00000000-0000-4000-8000-000000000001" },
    { prompt: " " },
    { prompt: "a\0b" },
    { prompt: "😀".repeat(513) },
  ]) {
    assert.throws(() => parseSecondaryInput({ action: "start", ...bad }));
  }
  const previous = {
    task: "Previous prompt",
    report: "Prior specialist report",
  };
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    prompt,
    [],
    false,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    [
      { role: "user", content: previous.task },
      { role: "assistant", content: previous.report },
    ],
  );
  await job.wait(
    new AbortController().signal,
    async (_endpoint, messages, _signal, tools) => {
      assert.deepEqual(messages.slice(1), [
        { role: "user", content: previous.task },
        { role: "assistant", content: previous.report },
        { role: "user", content: prompt },
      ]);
      assert.equal(tools.read, false);
      assert.equal(tools.jsonCheck, undefined);
      assert.equal(tools.liveRead, undefined);
      return { kind: "answer", text: "Done." };
    },
  );
});

test("an undeclared patch syntax tool cannot be dispatched even if the secondary tries to call it", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Inspect patch grammar",
    [],
    false,
    undefined,
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  const reply = parseReply({
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "syntax",
              type: "function",
              function: {
                name: "harmony_check_patch_syntax",
                arguments: '{"patchText":"test"}',
              },
            },
          ],
        },
      },
    ],
  });
  await assert.rejects(
    job.wait(
      new AbortController().signal,
      async (_endpoint, _messages, _signal, tools) => {
        assert.equal(tools.patchSyntax, undefined);
        return reply;
      },
    ),
    (error) =>
      error instanceof Error &&
      error.cause instanceof Error &&
      /Patch syntax checking is unavailable/u.test(error.cause.message),
  );
});

test("secondary syntax checks accept multiline patches and recover from exceeded budgets", async () => {
  const parse = (args: string) =>
    parseReply({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "syntax",
                type: "function",
                function: {
                  name: "harmony_check_patch_syntax",
                  arguments: args,
                },
              },
            ],
          },
        },
      ],
    });
  const patch =
    "*** Begin Patch\n*** Add File: note.txt\n" +
    "+line\n".repeat(500) +
    "*** End Patch\n";
  assert.equal(
    parse(JSON.stringify({ patchText: patch })).kind,
    "patch-syntax",
  );
  for (const args of [
    JSON.stringify({ patchText: "é".repeat(2049) }),
    " ".repeat(8193),
  ]) {
    const reply = parse(args);
    assert.equal(reply.kind, "patch-syntax-limit");
    if (reply.kind !== "patch-syntax-limit")
      throw new Error("Expected refusal");
    assert.equal(reply.call.function.arguments, "{}");
    const job = new SecondaryJob(
      "fixture",
      owner,
      endpoint,
      definition,
      "Inspect patch grammar",
      [],
      false,
      undefined,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    let calls = 0;
    assert.deepEqual(
      await job.wait(
        new AbortController().signal,
        async (_endpoint, messages, _signal, tools) => {
          assert.equal(tools.patchSyntax, true);
          if (++calls === 1) return reply;
          assert.deepEqual(messages.at(-1), {
            role: "tool",
            tool_call_id: "syntax",
            content:
              '{"status":"limit_exceeded","max_patch_bytes":4096,"max_argument_bytes":8192}',
          });
          return { kind: "answer", text: "Patch exceeded the limit." };
        },
        undefined,
        undefined,
        undefined,
        {
          checkPatchSyntax: async () =>
            assert.fail("Do not call the parser for oversized patch text"),
        },
      ),
      { kind: "completed", text: "Patch exceeded the limit." },
    );
  }
});

test("reviewed live read returns bounded resource errors without approving or disclosing content", async () => {
  const path = "note.txt";
  const disclosed = new Map<string, string>();
  const declined = new Set<string>();
  const context = { cwd: "/fixture" } as Parameters<typeof reviewedLiveRead>[0];
  const makeRead = (error: Error) =>
    reviewedLiveRead(
      context,
      {
        agent: "reader",
        recipient: "fixture",
        paths: [path],
        workspace: {
          root: "/fixture",
          cwd: "/fixture",
          root_identity: ["1", "2"],
          cwd_identity: ["1", "2"],
        },
        policy: {
          limits: { deny: [] },
          async check() {
            return "allow";
          },
          async verify() {},
        },
      },
      async () => {},
      disclosed,
      declined,
      async () => {
        throw error;
      },
    );
  const signal = new AbortController().signal;
  for (const [code, status] of [
    ["file_not_found", "file_unavailable"],
    ["read_failed", "file_unavailable"],
    ["limit_exceeded", "file_too_large"],
    ["unsupported_type", "unsupported_file_type"],
    ["not_regular_file", "unsupported_file_type"],
  ]) {
    assert.deepEqual(
      await makeRead(new HarmonyError("fixture", code!, "not exposed"))(
        path,
        signal,
      ),
      { status },
    );
  }
  await assert.rejects(
    makeRead(new HarmonyError("fixture", "permission_denied", "not exposed"))(
      path,
      signal,
    ),
    /permission_denied/,
  );
  assert.equal(disclosed.size, 0);
  assert.equal(declined.size, 0);
});

test("an approved file receipt requires both the original identity and content", async () => {
  const path = "note.txt";
  const context = { cwd: "/fixture" } as Parameters<typeof reviewedLiveRead>[0];
  const scope = {
    agent: "reader",
    recipient: "fixture",
    paths: [path],
    workspace,
    policy: { ...permit, limits: { deny: [] } },
  };
  const disclosed = new Map<string, string>();
  const signal = new AbortController().signal;
  let frame = { path, text: "Original reviewed text", identity: ["1", "2"] };
  const backend = async () => frame;
  const read = reviewedLiveRead(
    context,
    scope,
    async () => {},
    disclosed,
    new Set(),
    backend,
  );
  await read(path, signal, async () => "once");
  assert.equal(disclosed.size, 1);
  await verifyLiveReadReceipts(scope, disclosed, signal, backend);
  frame = { ...frame, identity: ["1", "3"] };
  await assert.rejects(
    verifyLiveReadReceipts(scope, disclosed, signal, backend),
    /live read evidence changed/,
  );
  frame = { ...frame, identity: ["1", "2"], text: "New contents" };
  await assert.rejects(
    verifyLiveReadReceipts(scope, disclosed, signal, backend),
    /live read evidence changed/,
  );
});

test("cancellation during a paused Read review never dispatches a second provider call", async () => {
  const job = new SecondaryJob(
    "fixture",
    owner,
    endpoint,
    definition,
    "Read a file",
    [],
    false,
    undefined,
    workspace,
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  const stop = new AbortController();
  let opened!: () => void;
  const entered = new Promise<void>((resolve) => {
    opened = resolve;
  });
  let calls = 0;
  const pending = job.wait(
    stop.signal,
    async () => {
      calls++;
      return {
        kind: "live-read",
        path: "note.txt",
        call: testCall("read", "harmony_read", { path: "note.txt" }),
      };
    },
    undefined,
    undefined,
    undefined,
    {
      read: async (_path, _signal, review) => {
        await review(
          (signal) =>
            new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve(undefined), {
                once: true,
              });
              opened();
            }),
        );
        return { status: "not_approved" };
      },
    },
  );
  await entered;
  stop.abort();
  await assert.rejects(pending, /cancelled or exceeded/);
  assert.equal(calls, 1);
  assert.equal(job.isRunning(), false);
});
