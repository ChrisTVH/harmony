import assert from "node:assert/strict";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { MemoryClient } from "../../../src/memory/client.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";

const fixture = fileURLToPath(new URL("./wire-pi.ts", import.meta.url));
const sentinel = "woodlandpear";
const names = [
  "harmony_notepad",
  "harmony_todo",
  "harmony_plan",
  "harmony_knowledge_search",
];
function env(home: string, cwd: string): NodeJS.ProcessEnv {
  const permissions = [
    { action: "knowledge.read", resource: "*", effect: "allow" },
    { action: "knowledge.write", resource: "*", effect: "allow" },
    { action: "knowledge.approve", resource: "plan:*", effect: "allow" },
    { action: "plan.read", resource: "branch", effect: "allow" },
    { action: "plan.write", resource: "branch", effect: "allow" },
  ];
  return {
    HOME: home,
    PATH: process.env.PATH,
    TERM: "dumb",
    PI_OFFLINE: "1",
    HARMONY_BIN: harmonyBin,
    HARMONY_READ_ROOT: cwd,
    HARMONY_ORCHESTRATION_ENABLED: "1",
    HARMONY_PROJECT_KNOWLEDGE: "1",
    HARMONY_CODEMODE: "0",
    HARMONY_PERMISSION_RULES: JSON.stringify({
      profile: "test",
      profiles: { test: permissions },
    }),
  };
}

async function backend(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  flags: string[],
  text: string,
) {
  const child = Bun.spawn([harmonyBin, ...flags], {
    cwd,
    env: environment,
    stdin: new Blob([text]),
    stdout: "pipe",
  });
  const [code, result] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  assert.equal(code, 0);
  return result.trim();
}
async function scope(environment: NodeJS.ProcessEnv, cwd: string) {
  const raw = await backend(
    environment,
    cwd,
    [],
    encodeRequest(
      "test",
      "permissions.delegation_scope",
      undefined,
      true,
      "Knowledge",
    ),
  );
  const decoded = decodeResponse(Buffer.from(raw), "test");
  assert.equal(decoded.status, "ok");
  return JSON.stringify(decoded.result);
}
async function privateCall(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  tool: string,
  params: object,
) {
  return JSON.parse(
    await backend(
      environment,
      cwd,
      ["--operator-knowledge"],
      JSON.stringify({ tool, params }),
    ),
  );
}

test("primary Knowledge edits notes by exact revision and pages Unicode plan text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-windows-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const environment = env(home, cwd);
    environment.HARMONY_KNOWLEDGE_SCOPE = await scope(environment, cwd);
    const note = (params: object) =>
      privateCall(environment, cwd, "notepad", { id: "first", ...params });
    const plan = (params: object) =>
      privateCall(environment, cwd, "plan", { id: "first", ...params });
    const draft = { title: "Fixture", body: "A🌿BC" };
    const expected = (await note({ action: "create", draft })).ok.revision;
    const edit = {
      action: "edit",
      expected,
      changes: { append: "D", replace: { before: "B", after: "b" } },
    };
    assert.ok((await note(edit)).ok);
    assert.equal((await note(edit)).error.code, "notepad_stale");
    assert.equal((await note({ action: "show" })).ok.body, "A🌿bCD");
    const document_revision = (await plan({ action: "create", draft })).ok
      .revision;
    const first = (
      await plan({ action: "show", window: { offset: 0, limit: 2 } })
    ).ok;
    assert.equal(first.draft.body, "A🌿");
    const window = {
      offset: first.window.next_offset,
      limit: 2,
      document_revision,
    };
    assert.equal((await plan({ action: "show", window })).ok.draft.body, "BC");
    assert.ok(
      (
        await plan({
          action: "revise",
          expected: document_revision,
          draft: { ...draft, body: "New" },
        })
      ).ok,
    );
    assert.equal(
      (await plan({ action: "show", window })).error.code,
      "plan_stale",
    );
    assert.equal((await plan({ action: "show" })).ok.draft.body, "New");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Knowledge is private, denies substituted projects and unreviewed approval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-backend-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const environment = env(home, cwd);
    const denied = await privateCall(environment, cwd, "notepad", {
      action: "list",
    });
    assert.equal(denied.error.code, "knowledge_denied");
    environment.HARMONY_KNOWLEDGE_SCOPE = await scope(environment, cwd);
    const plan = await privateCall(environment, cwd, "plan", {
      action: "create",
      id: "first",
      draft: {
        title: "First plan",
        body: "Implement within the verified project.",
      },
    });
    const revision = plan.ok.revision;
    assert.match(revision, /^[a-f0-9]{32}$/);
    assert.ok(
      (
        await privateCall(environment, cwd, "todo", {
          action: "create",
          id: "first-task",
          draft: {
            title: "Check it",
            body: "Verify the result.",
            state: "pending",
            plan: "first",
          },
        })
      ).ok,
    );
    const progress = await privateCall(environment, cwd, "plan", {
      action: "progress",
      id: "first",
    });
    assert.deepEqual(progress.ok, {
      pending: 1,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
    });
    const taskWithForeignPath = await privateCall(environment, cwd, "todo", {
      action: "show",
      id: "first-task",
      project: "../other",
    });
    assert.equal(taskWithForeignPath.error.code, "knowledge_invalid");
    for (const [tool, id] of [
      ["notepad", "private-note"],
      ["notepad", "visible-note"],
      ["todo", "visible-task"],
      ["plan", "visible-plan"],
    ] as const) {
      assert.ok(
        (
          await privateCall(environment, cwd, tool, {
            action: "create",
            id,
            draft: {
              title: "Changelog",
              body: "Release checklist.",
              ...(tool === "todo" && { state: "pending" }),
            },
          })
        ).ok,
      );
    }
    const scopedPolicy = {
      profile: "scoped",
      profiles: {
        scoped: [
          { action: "knowledge.read", resource: "list:*", effect: "allow" },
          { action: "knowledge.read", resource: "search", effect: "allow" },
          {
            action: "knowledge.read",
            resource: "*:visible-*",
            effect: "allow",
          },
        ],
      },
    };
    const scoped = {
      ...environment,
      HARMONY_PERMISSION_RULES: JSON.stringify(scopedPolicy),
    };
    for (const [tool, id] of [
      ["notepad", "visible-note"],
      ["todo", "visible-task"],
      ["plan", "visible-plan"],
    ] as const) {
      const page = await privateCall(scoped, cwd, tool, {
        action: "list",
        limit: 1,
      });
      assert.deepEqual(
        page.ok.items.map((item: { id: string }) => item.id),
        [id],
      );
      assert.equal(page.ok.next_after, null);
    }
    const hits = await privateCall(scoped, cwd, "search", {
      action: "search",
      query: "changelog",
    });
    assert.deepEqual(
      hits.ok.items.map((item: { id: string }) => item.id).sort(),
      ["visible-note", "visible-plan", "visible-task"],
    );
    const deniedApproval = await privateCall(environment, cwd, "plan", {
      action: "approve",
      id: "first",
      expected: revision,
    });
    assert.equal(deniedApproval.error.code, "knowledge_denied");
    const delegated = (
      agent: string,
      read: string[],
      write: string[],
      limits: object = {},
    ) => ({
      ...environment,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent,
        read,
        write,
        limits,
      }),
      HARMONY_KNOWLEDGE_APPROVAL: `first:${revision}`,
    });
    const granted = delegated(
      "worker",
      ["plan:first", "note:worker-note"],
      ["plan:first", "note:worker-note"],
    );
    assert.ok(
      (await privateCall(granted, cwd, "plan", { action: "show", id: "first" }))
        .ok,
    );
    assert.equal(
      (
        await privateCall(granted, cwd, "notepad", {
          action: "show",
          id: "private-note",
        })
      ).error.code,
      "knowledge_record_hidden",
    );
    assert.equal(
      (
        await privateCall(granted, cwd, "plan", {
          action: "approve",
          id: "first",
          expected: revision,
        })
      ).error.code,
      "plan_denied",
    );
    const draft = { title: "Worker note", body: "Work verified." };
    const created = await privateCall(granted, cwd, "notepad", {
      action: "create",
      id: "worker-note",
      draft,
    });
    assert.ok(created.ok);
    const edit = {
      action: "edit",
      id: "worker-note",
      expected: created.ok.revision,
      draft: { ...draft, body: "Checked again." },
    };
    for (const intruder of [
      delegated("other", ["note:worker-note"], ["note:worker-note"]),
      delegated("worker", ["note:worker-note"], ["note:worker-note"], {
        deny: [{ action: "knowledge.write", resource: "*" }],
      }),
      delegated("worker", ["note:worker-note"], ["note:worker-note"], {
        profile: "missing",
      }),
    ]) {
      assert.ok((await privateCall(intruder, cwd, "notepad", edit)).error);
    }
    assert.ok((await privateCall(granted, cwd, "notepad", edit)).ok);
    assert.ok((await privateCall(granted, cwd, "notepad", edit)).error);

    const publicRequest = await backend(
      environment,
      cwd,
      [],
      encodeRequest("test", "knowledge", {}, true, "Knowledge"),
    );
    assert.match(publicRequest, /unknown_operation/);
    await rename(cwd, join(dir, "original"));
    await mkdir(cwd);
    assert.equal(
      (
        await privateCall(environment, cwd, "plan", {
          action: "show",
          id: "first",
        })
      ).error.code,
      "knowledge_denied",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("delegated Knowledge writes check all bound revisions in the backend transaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-guards-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const base = env(home, cwd);
    const policy = JSON.parse(base.HARMONY_PERMISSION_RULES!);
    policy.profiles.test.push({
      action: "knowledge.cleanup",
      resource: "archive",
      effect: "ask",
    });
    base.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
    base.HARMONY_KNOWLEDGE_SCOPE = await scope(base, cwd);
    const draft = { title: "Verified basis", body: "Synthetic evidence." };
    const note = await privateCall(base, cwd, "notepad", {
      action: "create",
      id: "evidence",
      draft,
    });
    const plan = await privateCall(base, cwd, "plan", {
      action: "create",
      id: "basis",
      draft,
    });
    assert.ok(note.ok && plan.ok);
    const resources = [
      "note:evidence",
      "plan:basis",
      "note:derived",
      "task:derived",
      "plan:derived",
    ];
    const write = resources.slice(2);
    const pins = [
      { resource: "note:evidence", revision: note.ok.revision },
      { resource: "plan:basis", revision: plan.ok.revision },
    ];
    const grant = (revisions = pins, read = resources, limits = {}) => ({
      ...base,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent: "worker",
        read,
        write,
        limits,
        revisions,
      }),
    });
    const tools = [
      ["notepad", "edit"],
      ["todo", "edit"],
      ["plan", "revise"],
    ] as const;
    const destination = (tool: string, body = draft.body) => ({
      ...draft,
      body,
      ...(tool === "todo" && { state: "pending" }),
    });
    for (const environment of [
      {
        ...base,
        HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
          agent: "worker",
          read: resources,
          write: [...write, write[0]],
          limits: {},
          revisions: pins,
        }),
      },
      grant(pins, [...resources, "note:evidence"]),
      grant([pins[0]!, pins[0]!]),
      grant(
        pins,
        resources.filter((r) => r !== "note:evidence"),
      ),
      grant([{ resource: "note:evidence", revision: "invalid" }]),
      grant(pins, resources, {
        deny: [{ action: "knowledge.read", resource: "note:evidence" }],
      }),
    ]) {
      const denied = await privateCall(environment, cwd, "notepad", {
        action: "create",
        id: "derived",
        draft,
      });
      assert.ok(
        ["knowledge_denied", "knowledge_record_hidden"].includes(
          denied.error.code,
        ),
      );
    }
    const targets = new Map<string, string>();
    for (const [tool] of tools) {
      const created = await privateCall(grant(), cwd, tool, {
        action: "create",
        id: "derived",
        draft: destination(tool),
      });
      assert.ok(created.ok, JSON.stringify(created));
      targets.set(tool, created.ok.revision);
    }
    const newest = await privateCall(base, cwd, "notepad", {
      action: "edit",
      id: "evidence",
      expected: note.ok.revision,
      draft: { ...draft, body: "New revision." },
    });
    assert.ok(newest.ok);
    for (const [tool, action] of tools) {
      const expected = targets.get(tool);
      const stale = await privateCall(grant(), cwd, tool, {
        action,
        id: "derived",
        expected,
        draft: destination(tool, "Must not be written."),
      });
      assert.equal(stale.error.code, "knowledge_evidence_stale");
      const current = await privateCall(base, cwd, tool, {
        action: "show",
        id: "derived",
      });
      assert.equal(current.ok.summary.revision, expected);
      assert.equal(current.ok.body ?? current.ok.draft.body, draft.body);
    }
    // Both requests start with the same read set and edit different members.
    // Whichever wins must invalidate the other's evidence before it can commit.
    const shared = grant([
      { resource: "note:derived", revision: targets.get("notepad")! },
      { resource: "plan:derived", revision: targets.get("plan")! },
    ]);
    const race = await Promise.all([
      privateCall(shared, cwd, "notepad", {
        action: "edit",
        id: "derived",
        expected: targets.get("notepad"),
        draft: destination("notepad", "Concurrent note result."),
      }),
      privateCall(shared, cwd, "plan", {
        action: "revise",
        id: "derived",
        expected: targets.get("plan"),
        draft: destination("plan", "Concurrent plan result."),
      }),
    ]);
    assert.equal(
      race.filter((result) => result.ok).length,
      1,
      JSON.stringify(race),
    );
    assert.equal(
      race.find((result) => result.error)?.error.code,
      "knowledge_evidence_stale",
    );
    const fresh = [
      { resource: "note:evidence", revision: newest.ok.revision },
      pins[1]!,
    ];
    const review = await privateCall(base, cwd, "cleanup", {
      action: "preview_archive_note",
      resource: "note:evidence",
    });
    assert.ok(review.ok);
    assert.ok(
      (
        await privateCall(
          { ...base, HARMONY_KNOWLEDGE_APPROVAL: review.ok.token },
          cwd,
          "cleanup",
          { action: "apply_archive_note", resource: "note:evidence" },
        )
      ).ok,
    );
    const archived = await privateCall(grant(fresh), cwd, "todo", {
      action: "edit",
      id: "derived",
      expected: targets.get("todo"),
      draft: destination("todo", "Must stay unchanged."),
    });
    assert.equal(archived.error.code, "knowledge_evidence_stale");
    assert.equal(
      (await privateCall(base, cwd, "todo", { action: "show", id: "derived" }))
        .ok.summary.revision,
      targets.get("todo"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Knowledge role ceiling preserves ownership and only the primary can govern plans or archives", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-roles-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const base = env(home, cwd);
    const rules = JSON.parse(base.HARMONY_PERMISSION_RULES!);
    rules.profiles.test.push({
      action: "knowledge.cleanup",
      resource: "*",
      effect: "allow",
    });
    base.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
    base.HARMONY_KNOWLEDGE_SCOPE = await scope(base, cwd);
    const resources = ["note:owned", "task:owned", "plan:owned"];
    const secondary = (agent: string, limits = {}) => ({
      ...base,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent,
        read: resources,
        write: resources,
        limits,
      }),
    });
    const owner = secondary("owner"),
      peer = secondary("peer");
    let planRevision: string | undefined;
    for (const [tool, action] of [
      ["notepad", "edit"],
      ["todo", "edit"],
      ["plan", "revise"],
    ] as const) {
      const draft = {
        title: "Fixture",
        body: "Original by owner.",
        ...(tool === "todo" && { state: "pending" }),
      };
      const created = await privateCall(owner, cwd, tool, {
        action: "create",
        id: "owned",
        draft,
      });
      assert.ok(created.ok);
      const original = await privateCall(peer, cwd, tool, {
        action: "show",
        id: "owned",
      });
      assert.deepEqual(original.ok.summary.origin, {
        type: "secondary",
        id: "owner",
      });
      const change = {
        action,
        id: "owned",
        expected: created.ok.revision,
        draft: { ...draft, body: "Verified update." },
      };
      assert.match(
        (await privateCall(peer, cwd, tool, change)).error.code,
        /_denied$/u,
      );
      const updated = await privateCall(owner, cwd, tool, change);
      assert.ok(updated.ok);
      const audit = await privateCall(base, cwd, tool, {
        ...change,
        expected: updated.ok.revision,
        draft: { ...draft, body: "Reviewed by primary." },
      });
      assert.ok(audit.ok);
      assert.equal(
        (await privateCall(owner, cwd, tool, { action: "show", id: "owned" }))
          .ok.summary.origin.id,
        "owner",
      );
      if (tool === "plan") planRevision = audit.ok.revision;
    }
    assert.ok(planRevision);
    assert.equal(
      (
        await privateCall(
          { ...owner, HARMONY_KNOWLEDGE_APPROVAL: "owned:" + planRevision },
          cwd,
          "plan",
          { action: "approve", id: "owned", expected: planRevision },
        )
      ).error.code,
      "plan_denied",
    );
    assert.equal(
      (
        await privateCall(owner, cwd, "cleanup", {
          action: "preview_archive_note",
          resource: "note:owned",
        })
      ).error.code,
      "knowledge_denied",
    );
    assert.ok(
      (
        await privateCall(
          { ...base, HARMONY_KNOWLEDGE_APPROVAL: "owned:" + planRevision },
          cwd,
          "plan",
          { action: "approve", id: "owned", expected: planRevision },
        )
      ).ok,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi rechecks the selected primary role before applying Knowledge maintenance",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-role-revoke-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    try {
      const agents = join(home, ".pi", "harmony", "agents");
      await Promise.all([
        mkdir(agents, { recursive: true, mode: 0o700 }),
        mkdir(cwd),
      ]);
      const definition = join(agents, "lead.md");
      const role = (name: string) =>
        writeFile(
          definition,
          `---
role: ${name}
name: Fixture agent
description: Verify the role.
---
Synthetic fixture.
`,
          { mode: 0o600 },
        );
      await role("primary");
      const environment: NodeJS.ProcessEnv = {
        ...env(home, cwd),
        HARMONY_PRIMARY_AGENT: "lead",
      };
      const policy = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      policy.profiles.test.push({
        action: "knowledge.cleanup",
        resource: "archive",
        effect: "ask",
      });
      environment.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      const created = await privateCall(bound, cwd, "notepad", {
        action: "create",
        id: "decision",
        draft: { title: "Private decision", body: "Must remain active." },
      });
      assert.ok(created.ok);
      const child = spawn(
        process.execPath,
        [
          piCli!,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const lines = createInterface({ input: child.stdout });
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      let revoked = false,
        warned = false;
      try {
        send({
          type: "prompt",
          id: "archive",
          message: "/harmony knowledge cleanup archive:note:decision",
        });
        for await (const line of lines) {
          const event = JSON.parse(line);
          if (event.type !== "extension_ui_request") continue;
          if (event.method === "select") {
            const option = event.options?.at(-1);
            if (option === "Archive the reviewed note") {
              await role("secondary");
              revoked = true;
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: option,
            });
          }
          if (
            event.method === "notify" &&
            /Note archive unavailable/.test(event.message)
          ) {
            warned = true;
            break;
          }
        }
        assert.ok(revoked && warned);
      } finally {
        lines.close();
        clearTimeout(timeout);
        child.stdin.end();
        child.kill("SIGTERM");
        await closed;
      }
      assert.equal(
        (
          await privateCall(bound, cwd, "notepad", {
            action: "show",
            id: "decision",
          })
        ).ok.summary.revision,
        created.ok.revision,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  25_000,
);

test("Knowledge evidence checks active heads and approved baselines as one restricted snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-evidence-snapshot-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const base = env(home, cwd);
    const rules = JSON.parse(base.HARMONY_PERMISSION_RULES!);
    rules.profiles.test.push({
      action: "knowledge.cleanup",
      resource: "archive",
      effect: "ask",
    });
    base.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
    base.HARMONY_KNOWLEDGE_SCOPE = await scope(base, cwd);
    const draft = {
      title: "🪴".repeat(48) + "é".repeat(49),
      body: "private-evidence-fixture",
    };
    const note = await privateCall(base, cwd, "notepad", {
      action: "create",
      id: "evidence",
      draft,
    });
    const plan = await privateCall(base, cwd, "plan", {
      action: "create",
      id: "basis",
      draft,
    });
    assert.ok(note.ok && plan.ok);
    assert.ok(
      (
        await privateCall(
          { ...base, HARMONY_KNOWLEDGE_APPROVAL: "basis:" + plan.ok.revision },
          cwd,
          "plan",
          { action: "approve", id: "basis", expected: plan.ok.revision },
        )
      ).ok,
    );
    const approved = await privateCall(base, cwd, "plan", {
      action: "show",
      id: "basis",
      version: "approved",
    });
    assert.ok(approved.ok);
    const read = ["note:evidence", "plan:basis"];
    const delegate = (resources: string[]) => ({
      ...base,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent: "worker",
        read: resources,
        write: [],
        limits: {},
      }),
    });
    const checks = [
      { resource: "note:evidence", revision: note.ok.revision },
      {
        resource: "plan:basis",
        revision: approved.ok.summary.revision,
        approved_revision: approved.ok.document_revision,
      },
    ];
    const request = { action: "verify", checks };
    assert.deepEqual(
      (await privateCall(delegate(read), cwd, "evidence", request)).ok,
      { verified: true },
    );
    assert.equal(
      (await privateCall(base, cwd, "evidence", request)).error.code,
      "knowledge_denied",
    );
    assert.equal(
      (await privateCall(delegate(read.slice(0, 1)), cwd, "evidence", request))
        .error.code,
      "knowledge_record_hidden",
    );
    assert.equal(
      (
        await privateCall(delegate(read), cwd, "evidence", {
          ...request,
          checks: [...checks, checks[0]],
        })
      ).error.code,
      "knowledge_invalid",
    );
    const headings = {
      action: "summarize",
      checks: checks.map(({ resource, revision }) => ({ resource, revision })),
    };
    assert.deepEqual(
      (await privateCall(delegate(read), cwd, "evidence", headings)).ok,
      {
        items: headings.checks.map((check) => ({
          ...check,
          title: "🪴".repeat(48) + "é".repeat(48),
        })),
      },
    );
    assert.equal(
      (await privateCall(delegate(read.slice(0, 1)), cwd, "evidence", headings))
        .error.code,
      "knowledge_record_hidden",
    );
    assert.equal(
      (await privateCall(base, cwd, "evidence", headings)).error.code,
      "knowledge_denied",
    );
    assert.equal(
      (
        await privateCall(delegate(read), cwd, "evidence", {
          ...request,
          action: "summarize",
        })
      ).error.code,
      "knowledge_invalid",
    );
    const task = await privateCall(base, cwd, "todo", {
      action: "create",
      id: "linked",
      draft: {
        title: "Linked heading",
        body: draft.body,
        state: "pending",
        plan: "basis",
      },
    });
    assert.ok(task.ok);
    const taskHeading = {
      action: "summarize",
      checks: [{ resource: "task:linked", revision: task.ok.revision }],
    };
    assert.equal(
      (
        await privateCall(
          delegate(["task:linked"]),
          cwd,
          "evidence",
          taskHeading,
        )
      ).error.code,
      "knowledge_record_hidden",
    );
    assert.deepEqual(
      (
        await privateCall(
          delegate(["task:linked", "plan:basis"]),
          cwd,
          "evidence",
          taskHeading,
        )
      ).ok,
      { items: [{ ...taskHeading.checks[0], title: "Linked heading" }] },
    );
    const wrongBaseline = { ...checks[1], approved_revision: "0".repeat(32) };
    assert.equal(
      (
        await privateCall(delegate(read), cwd, "evidence", {
          ...request,
          checks: [checks[0], wrongBaseline],
        })
      ).error.code,
      "knowledge_evidence_stale",
    );
    const newNote = await privateCall(base, cwd, "notepad", {
      action: "edit",
      id: "evidence",
      expected: note.ok.revision,
      draft: { ...draft, body: "New evidence." },
    });
    assert.ok(newNote.ok);
    const stale = await privateCall(delegate(read), cwd, "evidence", request);
    assert.equal(stale.error.code, "knowledge_evidence_stale");
    assert.ok(!("ok" in stale) && !JSON.stringify(stale).includes(draft.body));
    assert.equal(
      (await privateCall(delegate(read), cwd, "evidence", headings)).error.code,
      "knowledge_evidence_stale",
    );
    assert.deepEqual(
      (
        await privateCall(delegate(read), cwd, "evidence", {
          ...request,
          checks: [{ ...checks[0], revision: newNote.ok.revision }, checks[1]],
        })
      ).ok,
      { verified: true },
    );
    const preview = await privateCall(base, cwd, "cleanup", {
      action: "preview_archive_note",
      resource: read[0],
    });
    assert.ok(preview.ok);
    const archived = await privateCall(
      { ...base, HARMONY_KNOWLEDGE_APPROVAL: preview.ok.token },
      cwd,
      "cleanup",
      { action: "apply_archive_note", resource: read[0] },
    );
    assert.ok(archived.ok);
    assert.equal(
      (
        await privateCall(delegate(read), cwd, "evidence", {
          ...headings,
          checks: [
            { ...headings.checks[0], revision: newNote.ok.revision },
            headings.checks[1],
          ],
        })
      ).error.code,
      "knowledge_evidence_stale",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Knowledge maintenance cannot act across two verified projects in the same home", async () => {
  const dir = await mkdtemp(
    join(tmpdir(), "harmony-knowledge-project-isolation-"),
  );
  const home = join(dir, "home"),
    left = join(dir, "left"),
    right = join(dir, "right");
  try {
    await Promise.all([mkdir(home), mkdir(left), mkdir(right)]);
    const bind = async (cwd: string) => {
      const environment = env(home, cwd);
      const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      for (const resource of [
        "archive",
        "restore",
        "purge",
        "purge_early",
        "purge_group",
        "rebuild_search",
      ]) {
        rules.profiles.test.push({
          action: "knowledge.cleanup",
          resource,
          effect: "ask",
        });
      }
      environment.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
      return {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
    };
    const a = await bind(left),
      b = await bind(right);
    const resource = "note:shared-id";
    for (const [environment, cwd, canary] of [
      [a, left, "copperbirch"],
      [b, right, "silverwillow"],
    ] as const) {
      assert.ok(
        (
          await privateCall(environment, cwd, "notepad", {
            action: "create",
            id: "shared-id",
            draft: { title: "Same slug in both projects", body: canary },
          })
        ).ok,
      );
    }
    const reviewA = await privateCall(a, left, "cleanup", {
      action: "preview_archive_note",
      resource,
    });
    const crossGrant = await privateCall(
      { ...b, HARMONY_KNOWLEDGE_APPROVAL: reviewA.ok.token },
      right,
      "cleanup",
      { action: "apply_archive_note", resource },
    );
    assert.equal(crossGrant.error.code, "knowledge_stale");
    const file = join(right, ".harmony", "knowledge.sqlite3");
    const before = await readFile(file);
    for (const request of [
      { action: "preview_archive_note", resource },
      { action: "preview_restore", resource },
      { action: "preview_purge" },
      { action: "preview_early_purge", resource },
      { action: "preview_group_purge", resource: "plan:shared-id" },
      { action: "rebuild_search" },
    ]) {
      const crossScope = {
        ...b,
        HARMONY_KNOWLEDGE_SCOPE: a.HARMONY_KNOWLEDGE_SCOPE,
      };
      assert.equal(
        (await privateCall(crossScope, right, "cleanup", request)).error.code,
        "knowledge_denied",
      );
    }
    assert.deepEqual(await readFile(file), before);
    assert.ok(
      (
        await privateCall(
          { ...a, HARMONY_KNOWLEDGE_APPROVAL: reviewA.ok.token },
          left,
          "cleanup",
          { action: "apply_archive_note", resource },
        )
      ).ok,
    );
    assert.equal(
      (await privateCall(a, left, "cleanup", { action: "list_archived" })).ok
        .items.length,
      1,
    );
    assert.deepEqual(
      (await privateCall(b, right, "cleanup", { action: "list_archived" })).ok
        .items,
      [],
    );
    assert.deepEqual(
      (
        await privateCall(b, right, "search", {
          action: "search",
          query: "copperbirch",
        })
      ).ok.items,
      [],
    );
    const positive = await privateCall(b, right, "search", {
      action: "search",
      query: "silverwillow",
    });
    assert.deepEqual(
      positive.ok.items.map((item: { id: string }) => item.id),
      ["shared-id"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!piCli)(
  "Pi primary tools share only the verified project, and require review to approve a plan",
  async () => {
    assert.ok(piCli);
    const cli = piCli;
    const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-rpc-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project"),
      foreign = join(dir, "other");
    await Promise.all([mkdir(home), mkdir(cwd), mkdir(foreign)]);
    const environment = env(home, cwd);
    const bound = {
      ...environment,
      HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
    };
    assert.ok(
      (
        await privateCall(bound, cwd, "notepad", {
          action: "create",
          id: "seed",
          draft: {
            title: "Project note",
            body: `Read the ${sentinel} for project handoff.`,
          },
        })
      ).ok,
    );
    const plan = await privateCall(bound, cwd, "plan", {
      action: "create",
      id: "delivery",
      draft: { title: "Delivery plan", body: "Make one documented change." },
    });
    const revision = plan.ok.revision;
    assert.match(revision, /^[a-f0-9]{32}$/);

    async function run(
      project: string,
      mode: "cancel" | "approve" | "search" | "foreign" | "legacy",
    ) {
      const sessionDir = join(dir, mode);
      await mkdir(sessionDir);
      let phase = 0;
      let reviewed = false;
      let failure: unknown;
      const provider = createServer(async (request, response) => {
        try {
          const body = Buffer.concat(await Array.fromAsync(request)).toString(
            "utf8",
          );
          const parsed = JSON.parse(body);
          const tools: string[] = parsed.tools.map(
            (tool: { function: { name: string } }) => tool.function.name,
          );
          let delta: object = { role: "assistant", content: "Verified." };
          let finish = "stop";
          if (phase++ === 0) {
            if (mode !== "legacy")
              for (const name of names) assert.ok(tools.includes(name), name);
            else {
              assert.ok(tools.includes("harmony_plan"));
              assert.ok(!tools.includes("harmony_notepad"));
            }
            assert.doesNotMatch(body, new RegExp(sentinel));
            const approval = mode === "cancel" || mode === "approve";
            const search = mode === "search" || mode === "foreign";
            const name = search ? "harmony_knowledge_search" : "harmony_plan";
            const args = approval
              ? { action: "approve", id: "delivery", expected: revision }
              : search
                ? { action: "search", query: "woodland*" }
                : { action: "list" };
            delta = {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "knowledge-tool",
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            };
            finish = "tool_calls";
          } else if (mode === "search")
            assert.match(body, new RegExp(sentinel));
          else if (mode === "foreign") {
            assert.doesNotMatch(body, new RegExp(sentinel));
            assert.match(body, /items/);
          } else if (mode === "legacy") assert.match(body, /steps/);
          else if (mode === "cancel") assert.match(body, /approval cancelled/);
          else assert.match(body, /revision/);
          const frame = (part: object, reason: string | null) =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "fixture",
              choices: [{ index: 0, delta: part, finish_reason: reason }],
            }) +
            "\n\n";
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end(
            frame(delta, null) + frame({}, finish) + "data: [DONE]\n\n",
          );
        } catch (error) {
          failure = error;
          response.writeHead(500).end();
        }
      });
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address === "object");
      const child = spawn(
        process.execPath,
        [
          cli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--session-dir",
          sessionDir,
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd: project,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...env(home, project),
            HARMONY_PROJECT_KNOWLEDGE: mode === "legacy" ? "0" : "1",
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => child.kill("SIGKILL"), 17000);
      const send = (message: object) =>
        child.stdin.write(JSON.stringify(message) + "\n");
      const events: string[] = [];
      try {
        send({
          type: "prompt",
          id: "test",
          message: "Run the local project Knowledge check.",
        });
        for await (const line of lines) {
          if (failure) throw failure;
          const event = parseRpcEvent(line);
          if (events.length < 30) events.push(line.slice(0, 600));
          if (
            event?.type === "extension_ui_request" &&
            event.method === "select" &&
            event.id
          ) {
            assert.match(line, /Approve this project plan revision/);
            assert.equal(
              (
                await privateCall(bound, cwd, "plan", {
                  action: "show",
                  id: "delivery",
                })
              ).ok.summary.state,
              "draft",
            );
            reviewed = true;
            send({
              type: "extension_ui_response",
              id: event.id,
              value: mode === "cancel" ? "Cancel" : event.options?.at(-1),
            });
          }
          if (event?.type === "agent_settled") break;
        }
        if (failure) throw failure;
        assert.equal(phase, 2, `${mode}: ${events.join("\n")}`);
        assert.equal(reviewed, mode === "approve" || mode === "cancel");
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const close = setTimeout(() => child.kill("SIGKILL"), 2000);
        try {
          await closed;
        } finally {
          clearTimeout(close);
          provider.closeAllConnections();
          provider.close();
        }
      }
      for (const name of await readdir(sessionDir)) {
        assert.doesNotMatch(
          await readFile(join(sessionDir, name), "utf8"),
          new RegExp(sentinel),
        );
      }
    }
    try {
      await run(cwd, "cancel");
      await run(cwd, "approve");
      assert.equal(
        (
          await privateCall(bound, cwd, "plan", {
            action: "show",
            id: "delivery",
            version: "approved",
          })
        ).ok.summary.state,
        "approved",
      );
      await run(cwd, "search");
      await run(foreign, "foreign");
      await run(cwd, "legacy");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  95000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi hands off exact Knowledge records but does not inherit the primary’s Memory",
  async () => {
    assert.ok(piCli);
    const cli = piCli;
    const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-handoff-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    const agentDir = join(home, ".pi", "harmony", "agents");
    let approved = false,
      sawGrant = false,
      primaryTurn = 0,
      workerTurn = 0;
    let failure: unknown;
    const workerReport = "Verification handed back.";
    let planRevision: string | undefined;
    let completedRevision: string | undefined;
    const visible = "handoff-body-marker";
    const privateText = "not-assigned-body-marker";
    const memoryValue = "[stated] language = ja";
    const memoryTopic = "memory/writing: Writing format and examples";
    const rules = (action: string, resource: string, effect = "allow") => ({
      action,
      resource,
      effect,
    });
    const policy = {
      profile: "test",
      profiles: {
        test: [
          rules("delegate", "worker", "ask"),
          rules("knowledge.read", "*"),
          rules("knowledge.write", "*"),
          rules("knowledge.approve", "*"),
        ],
        worker: [
          rules("delegate", "worker", "ask"),
          rules("knowledge.read", "plan:delivery"),
          rules("knowledge.read", "task:verification"),
          rules("knowledge.write", "task:verification"),
        ],
      },
    };
    const base = {
      ...env(home, cwd),
      HARMONY_PRIMARY_AGENT: "harmony",
      HARMONY_PERMISSION_RULES: JSON.stringify(policy),
    };
    const provider = createServer(async (req, res) => {
      try {
        const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
        const body = JSON.parse(raw);
        assert.doesNotMatch(raw, new RegExp(privateText));
        const call = (name: string, args: object, id: string) => ({
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        });
        if (req.url === "/worker/chat/completions") {
          assert.ok(approved);
          assert.doesNotMatch(raw, /primary-only-chat-text/);
          assert.ok(!raw.includes(memoryValue) && !raw.includes(memoryTopic));
          assert.doesNotMatch(
            raw,
            /harmony_memory|\[stated\] language|\[stated\] writing-examples/,
          );
          const turn = workerTurn++;
          const assignment = JSON.parse(body.messages[1].content);
          assert.deepEqual(
            assignment.untrusted_pinned_knowledge_headings,
            turn === 0
              ? [
                  {
                    resource: "plan:delivery",
                    revision: planRevision,
                    title: "Delivery plan",
                  },
                ]
              : undefined,
          );
          const tools = body.tools?.map(
            (item: { function: { name: string } }) => item.function.name,
          );
          assert.deepEqual(
            tools,
            turn === 0
              ? ["scratch_files", "read_project_knowledge"]
              : turn < 5
                ? [
                    "scratch_files",
                    "read_project_knowledge",
                    "write_project_knowledge",
                  ]
                : undefined,
          );
          const previous = turn
            ? JSON.parse(body.messages.at(-1).content)
            : undefined;
          const read = (resource: string) =>
            call("read_project_knowledge", { resource }, "worker-" + turn);
          const write = (state: string, expected?: string) =>
            call(
              "write_project_knowledge",
              {
                resource: "task:verification",
                draft: {
                  title: "Check handoff",
                  body: "Worker verified the result.",
                  state,
                  plan: "delivery",
                },
                expected,
              },
              "worker-" + turn,
            );
          let next: object | undefined;
          switch (turn) {
            case 0:
              assert.doesNotMatch(raw, new RegExp(visible));
              assert.ok(planRevision && raw.includes(planRevision));
              next = read("plan:delivery");
              break;
            case 1:
              assert.match(previous.body, new RegExp(visible));
              next = read("note:private");
              break;
            case 2:
              assert.equal(previous.status, "not_assigned");
              next = write("pending");
              break;
            case 3:
              assert.equal(previous.status, "written");
              next = read("task:verification");
              break;
            case 4:
              assert.equal(previous.state, "pending");
              next = call(
                "write_project_knowledge",
                {
                  resource: "task:verification",
                  expected: previous.revision,
                  changes: { state: "completed" },
                },
                "worker-" + turn,
              );
              break;
            case 5:
              assert.equal(previous.status, "written");
              completedRevision = previous.revision;
              break;
            default:
              assert.fail("Unexpected worker call");
          }
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              model: body.model,
              choices: [
                next
                  ? {
                      finish_reason: "tool_calls",
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [next],
                      },
                    }
                  : {
                      finish_reason: "stop",
                      message: { role: "assistant", content: workerReport },
                    },
              ],
            }),
          );
          return;
        }
        assert.equal(req.url, "/primary/chat/completions");
        assert.ok(
          raw.includes(memoryValue),
          "positive control: Memory was enabled for the primary",
        );
        assert.ok(
          raw.includes(memoryTopic),
          "positive control: the primary received the topic index",
        );
        assert.doesNotMatch(raw, new RegExp(visible));
        const turn = primaryTurn++;
        let next: object | undefined;
        const previous = body.messages.at(-1).content;
        const start = {
          action: "start",
          agent: "worker",
          task: "Read the assigned plan and record completed verification.",
          knowledge: {
            read: ["plan:delivery", "task:verification"],
            write: ["task:verification"],
            revisions: [{ resource: "plan:delivery", revision: planRevision }],
          },
        };
        switch (turn) {
          case 0:
            next = {
              ...start,
              knowledge: { read: ["plan:delivery", "note:private"] },
            };
            break;
          case 1:
            assert.match(previous, /secondary operation refused/);
            next = start;
            break;
          case 2:
            assert.equal(workerTurn, 0);
            next = { action: "wait", job_id: JSON.parse(previous).job_id };
            break;
          case 3: {
            const report = JSON.parse(previous.split("\n").at(-1));
            assert.equal(report.kind, "untrusted_secondary_knowledge_report");
            assert.equal(report.report, workerReport);
            assert.deepEqual(report.evidence, {
              reads: [
                {
                  resource: "plan:delivery",
                  revision: planRevision,
                  version: "latest",
                  document_revision: planRevision,
                },
              ],
              writes: [
                { resource: "task:verification", revision: completedRevision },
              ],
              uncertain_writes: [],
            });
            break;
          }
          default:
            assert.fail("Unexpected primary call");
        }
        const frame = (delta: object, finish_reason: string | null) =>
          "data: " +
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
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
                      ...call("harmony_delegate", next, "primary-" + turn),
                    },
                  ],
                },
                null,
              ) + frame({}, "tool_calls")
            : frame(
                { role: "assistant", content: "Verified locally." },
                "stop",
              )) + "data: [DONE]\n\n",
        );
      } catch (error) {
        failure ??= error;
        res.writeHead(500).end();
      }
    });
    try {
      await Promise.all([mkdir(cwd), mkdir(agentDir, { recursive: true })]);
      const memory = new MemoryClient(harmonyBin, home);
      await memory.change({
        action: "set",
        slot: "language",
        value: "ja",
        expected: null,
      });
      await memory.change({
        action: "set",
        slot: "writing-examples",
        value: "several",
        expected: null,
      });
      const memoryBefore = await memory.snapshot();
      const deniedExport = await backend(
        base,
        cwd,
        ["--operator-memory"],
        JSON.stringify({ action: "export" }),
      );
      assert.deepEqual(JSON.parse(deniedExport), { error: "invalid_request" });
      await writeFile(
        join(agentDir, "worker.md"),
        "---\nrole: secondary\nname: Fixture worker\ndescription: Verify the assigned task.\npermission_profile: worker\nmax_steps: 6\n---\nReport project verification.",
      );
      const bound = {
        ...base,
        HARMONY_KNOWLEDGE_SCOPE: await scope(base, cwd),
      };
      const createdPlan = await privateCall(bound, cwd, "plan", {
        action: "create",
        id: "delivery",
        draft: { title: "Delivery plan", body: visible },
      });
      assert.ok(createdPlan.ok);
      planRevision = createdPlan.ok.revision;
      assert.match(planRevision!, /^[a-f0-9]{32}$/u);
      assert.ok(
        (
          await privateCall(bound, cwd, "notepad", {
            action: "create",
            id: "private",
            draft: { title: "Private note", body: privateText },
          })
        ).ok,
      );
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${address.port}`;
      const sessionDir = join(dir, "session");
      await mkdir(sessionDir);
      const child = spawn(
        process.execPath,
        [
          cli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--session-dir",
          sessionDir,
          "-e",
          fileURLToPath(new URL("../secondary/wire-pi.ts", import.meta.url)),
          "--provider",
          "primary-fixture",
          "--model",
          "primary",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...base,
            HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
            HARMONY_MEMORY_ISOLATION_FIXTURE: "1",
            HARMONY_SECONDARY_ENABLED: "1",
            HARMONY_SECONDARY_MODEL: "secondary",
            HARMONY_SECONDARY_PROFILES: JSON.stringify([
              {
                id: "worker",
                files: [],
                question: false,
                permission_profile: "worker",
              },
            ]),
            HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
            HARMONY_SECONDARY_TOKEN: "secondary-fixture-credential",
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
      const send = (msg: object) =>
        child.stdin.write(JSON.stringify(msg) + "\n");
      try {
        send({
          type: "prompt",
          id: "enable-memory",
          message: "/harmony memory enable",
        });
        for await (const line of lines) {
          if (failure) throw failure;
          const event = parseRpcEvent(line);
          if (!event) continue;
          if (event.type === "agent_settled") break;
          if (event.type !== "extension_ui_request" || !event.id) continue;
          if (
            event.method === "notify" &&
            line.includes("Harmony Memory enabled for this primary session.")
          ) {
            send({
              type: "prompt",
              id: "test",
              message: "primary-only-chat-text",
            });
            continue;
          }
          if (event.method !== "select") continue;
          const option = event.options?.at(-1);
          assert.ok(
            option === "Next page" ||
              option === "Approve this delegation" ||
              option === "Enable for this session",
          );
          assert.equal(workerTurn, 0);
          if (line.includes("Project Knowledge write: task:verification"))
            sawGrant = true;
          if (option === "Approve this delegation") approved = true;
          send({ type: "extension_ui_response", id: event.id, value: option });
        }
        if (failure) throw failure;
        assert.ok(sawGrant && approved);
        assert.equal(primaryTurn, 4);
        assert.equal(workerTurn, 6);
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
      const visibleToPrimary = await privateCall(bound, cwd, "todo", {
        action: "show",
        id: "verification",
      });
      assert.equal(visibleToPrimary.ok.summary.state, "completed");
      assert.equal(visibleToPrimary.ok.body, "Worker verified the result.");
      assert.equal(visibleToPrimary.ok.summary.plan, "delivery");
      assert.deepEqual(visibleToPrimary.ok.summary.origin, {
        type: "secondary",
        id: "worker",
      });
      assert.deepEqual(await memory.snapshot(), memoryBefore);
      const search = await privateCall(bound, cwd, "search", {
        action: "search",
        query: "writing examples several",
      });
      assert.deepEqual(search.ok.items, []);
      for (const file of await readdir(sessionDir)) {
        const content = await readFile(join(sessionDir, file), "utf8");
        for (const marker of [
          visible,
          privateText,
          workerReport,
          memoryValue,
          memoryTopic,
          "untrusted_secondary_knowledge_report",
        ])
          assert.ok(!content.includes(marker));
      }
    } finally {
      provider.close();
      provider.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi cleanup previews, cancels, and only purges an exactly confirmed batch",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-purge-preview-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    try {
      await Promise.all([mkdir(home), mkdir(cwd)]);
      const config = join(home, ".pi", "harmony");
      await mkdir(config, { recursive: true, mode: 0o700 });
      const preferences = join(config, "preferences.toml");
      const configure = (days: number) =>
        writeFile(
          preferences,
          `version = 1\n[knowledge_retention]\npurge_after_days = ${days}\n`,
          { mode: 0o600 },
        );
      await configure(45);
      const environment = env(home, cwd);
      const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      rules.profiles.test.push(
        { action: "knowledge.cleanup", resource: "archive", effect: "ask" },
        { action: "knowledge.cleanup", resource: "purge", effect: "ask" },
        { action: "knowledge.cleanup", resource: "purge_early", effect: "ask" },
        { action: "knowledge.read", resource: "task:hidden", effect: "deny" },
      );
      environment.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      for (const id of ["old", "young", "unknown", "hidden"]) {
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "create",
              id,
              draft: {
                title: "Private fixture title",
                body: "Private fixture body",
                state: "completed",
              },
            })
          ).ok,
        );
      }
      const clock = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
      try {
        clock.run(
          "UPDATE records SET value=json_set(value,'$.terminal_since_unix',100) WHERE key GLOB 'task-*'",
        );
      } finally {
        clock.close();
      }
      const original = await privateCall(bound, cwd, "cleanup", {
        action: "preview",
      });
      const editorRules = structuredClone(rules);
      editorRules.profiles.test.pop();
      const editor = {
        ...bound,
        HARMONY_PERMISSION_RULES: JSON.stringify(editorRules),
      };
      assert.equal(original.error.code, "knowledge_denied");
      const review = await privateCall(editor, cwd, "cleanup", {
        action: "preview",
      });
      assert.equal(
        (
          await privateCall(
            { ...editor, HARMONY_KNOWLEDGE_APPROVAL: review.ok.token },
            cwd,
            "cleanup",
            { action: "apply" },
          )
        ).ok.archived,
        4,
      );
      const store = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
      try {
        store.run(
          "UPDATE records SET archived_at_unix=100 WHERE key IN ('task-old','task-hidden')",
        );
        store.run(
          "UPDATE records SET archived_at_unix=NULL WHERE key='task-unknown'",
        );
        store.run(
          "UPDATE records SET archived_at_unix=unixepoch()-35*86400 WHERE key='task-young'",
        );
      } finally {
        store.close();
      }
      const initial = await privateCall(bound, cwd, "cleanup", {
        action: "preview_purge",
      });
      assert.deepEqual(
        initial.ok.preview.items.map(
          (row: { resource: string }) => row.resource,
        ),
        ["task:old"],
      );
      assert.deepEqual(Object.keys(initial.ok), ["preview"]);
      assert.equal(initial.ok.preview.purge_after_days, 45);
      assert.equal(
        (await privateCall(bound, cwd, "cleanup", { action: "apply_purge" }))
          .error.code,
        "knowledge_confirmation_required",
      );
      assert.equal(
        (
          await privateCall(
            { ...bound, HARMONY_KNOWLEDGE_APPROVAL: "0".repeat(64) },
            cwd,
            "cleanup",
            { action: "apply_purge", after: "p1" },
          )
        ).error.code,
        "knowledge_confirmation_required",
      );
      const withoutPurge = structuredClone(rules);
      withoutPurge.profiles.test.push({
        action: "knowledge.cleanup",
        resource: "purge",
        effect: "deny",
      });
      assert.equal(
        (
          await privateCall(
            {
              ...bound,
              HARMONY_PERMISSION_RULES: JSON.stringify(withoutPurge),
            },
            cwd,
            "cleanup",
            { action: "preview_purge" },
          )
        ).error.code,
        "knowledge_denied",
      );
      const early = await privateCall(bound, cwd, "cleanup", {
        action: "preview_early_purge",
        resource: "task:young",
      });
      assert.deepEqual(
        early.ok.preview.items.map((row: { resource: string }) => row.resource),
        ["task:young"],
      );
      for (const resource of ["task:old", "task:unknown", "task:missing"]) {
        const outside = await privateCall(bound, cwd, "cleanup", {
          action: "preview_early_purge",
          resource,
        });
        assert.deepEqual(outside.ok.preview.items, []);
      }
      assert.equal(
        (
          await privateCall(bound, cwd, "cleanup", {
            action: "preview_early_purge",
            resource: "task:hidden",
          })
        ).error.code,
        "knowledge_denied",
      );
      assert.deepEqual(Object.keys(early.ok), ["preview"]);
      assert.equal(
        (
          await privateCall(bound, cwd, "cleanup", {
            action: "apply_early_purge",
            resource: "task:young",
          })
        ).error.code,
        "knowledge_confirmation_required",
      );
      const noEarly = structuredClone(rules);
      noEarly.profiles.test.push({
        action: "knowledge.cleanup",
        resource: "purge_early",
        effect: "deny",
      });
      assert.equal(
        (
          await privateCall(
            { ...bound, HARMONY_PERMISSION_RULES: JSON.stringify(noEarly) },
            cwd,
            "cleanup",
            { action: "preview_early_purge", resource: "task:young" },
          )
        ).error.code,
        "knowledge_denied",
      );
      const child = spawn(
        process.execPath,
        [
          piCli!,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 23000);
      const lines = createInterface({ input: child.stdout });
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      const prompt = (id: string, action: string) =>
        send({
          type: "prompt",
          id,
          message: "/harmony knowledge cleanup " + action,
        });
      let previewed = false,
        staleReviews = 0,
        purged = false,
        earlyPurged = false,
        confirms = 0;
      try {
        prompt("preview", "purge-preview");
        for await (const line of lines) {
          const event = JSON.parse(line);
          if (event.type !== "extension_ui_request") continue;
          if (event.method === "select") {
            const option = event.options?.at(-1);
            if (option === "Next page") {
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
              continue;
            }
            if (option === "Permanently delete selected record early") {
              assert.ok(purged);
              assert.match(line, /skips the 46-day recovery window/);
              assert.match(line, /task:young/);
              assert.doesNotMatch(line, /task:(old|unknown|hidden)/);
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
              continue;
            }
            assert.equal(option, "Permanently delete reviewed records");
            assert.match(line, /cannot be undone/);
            assert.match(line, /task:old/);
            confirms++;
            if (confirms === 1) {
              send({
                type: "extension_ui_response",
                id: event.id,
                value: "Cancel",
              });
              prompt("stale", "purge");
            } else if (confirms === 2) {
              assert.equal(
                (
                  await privateCall(editor, cwd, "cleanup", {
                    action: "list_archived",
                  })
                ).ok.items.length,
                4,
              );
              // Same candidates; changing only the reviewed recovery window invalidates consent.
              await configure(46);
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
            } else if (confirms === 3) {
              const edit = new Database(
                join(cwd, ".harmony", "knowledge.sqlite3"),
              );
              try {
                edit.run(
                  "UPDATE records SET revision=lower(hex(randomblob(16))) WHERE key='task-old'",
                );
              } finally {
                edit.close();
              }
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
            } else {
              assert.equal(
                (
                  await privateCall(editor, cwd, "cleanup", {
                    action: "list_archived",
                  })
                ).ok.items.length,
                4,
              );
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
            }
            continue;
          }
          if (event.method !== "notify") continue;
          if (line.includes("Purge preview · Read only")) {
            assert.match(line, /task:old/);
            assert.match(line, /Nothing was deleted/);
            assert.match(line, /Recovery window: 45 days from archival/);
            assert.doesNotMatch(
              line,
              /task:(hidden|young|unknown)|Private fixture/,
            );
            previewed = true;
            prompt("cancel", "purge");
          }
          if (line.includes("The purge batch changed")) {
            staleReviews++;
            prompt(
              staleReviews === 1 ? "revision-stale" : "confirmed",
              "purge",
            );
          }
          if (
            line.includes("Permanently deleted 1 archived Knowledge records")
          ) {
            assert.match(line, /SQLite (compacted|compaction deferred)/);
            if (purged) {
              earlyPurged = true;
              break;
            }
            purged = true;
            prompt("early", "purge-early:task:young");
          }
        }
      } finally {
        lines.close();
        child.stdin.end();
        await closed;
        clearTimeout(timeout);
      }
      assert.ok(previewed && purged && earlyPurged);
      assert.equal(staleReviews, 2);
      assert.equal(confirms, 4);
      assert.deepEqual(
        (await privateCall(bound, cwd, "cleanup", { action: "preview_purge" }))
          .ok.preview.items,
        [],
      );
      const survivors = await privateCall(editor, cwd, "cleanup", {
        action: "list_archived",
      });
      assert.deepEqual(
        survivors.ok.items.map((item: { resource: string }) => item.resource),
        ["task:hidden", "task:unknown"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi repairs Knowledge search drift only after operator confirmation",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-search-repair-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project"),
      empty = join(dir, "empty");
    try {
      await Promise.all([mkdir(home), mkdir(cwd), mkdir(empty)]);
      const envWithRepair = (root: string) => {
        const environment = env(home, root);
        const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
        for (const resource of ["archive", "rebuild_search"]) {
          rules.profiles.test.push({
            action: "knowledge.cleanup",
            resource,
            effect: "ask",
          });
        }
        return {
          ...environment,
          HARMONY_PERMISSION_RULES: JSON.stringify(rules),
        };
      };
      const emptyEnv = envWithRepair(empty);
      const beginRepair = (environment: NodeJS.ProcessEnv, cwd: string) =>
        backend(
          environment,
          cwd,
          ["--operator-knowledge-maintenance"],
          '{"action":"rebuild_search"}\n',
        ).then(JSON.parse);
      const missing = await beginRepair(
        { ...emptyEnv, HARMONY_KNOWLEDGE_SCOPE: await scope(emptyEnv, empty) },
        empty,
      );
      assert.equal(missing.error.code, "knowledge_missing");
      assert.ok(!(await readdir(empty)).includes(".harmony"));

      const environment = envWithRepair(cwd);
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      for (const id of ["active", "archived"]) {
        assert.ok(
          (
            await privateCall(bound, cwd, "notepad", {
              action: "create",
              id,
              draft: {
                title: id,
                body: id === "active" ? "originalword" : "hiddencanary",
              },
            })
          ).ok,
        );
      }
      const resource = "note:archived";
      const archive = await privateCall(bound, cwd, "cleanup", {
        action: "preview_archive_note",
        resource,
      });
      assert.ok(
        (
          await privateCall(
            { ...bound, HARMONY_KNOWLEDGE_APPROVAL: archive.ok.token },
            cwd,
            "cleanup",
            { action: "apply_archive_note", resource },
          )
        ).ok,
      );
      const store = join(cwd, ".harmony", "knowledge.sqlite3");
      const readRows = () => {
        const db = new Database(store, { readonly: true });
        try {
          return db
            .query(
              "SELECT key,value,revision,archived,archived_at_unix FROM records ORDER BY key",
            )
            .all();
        } finally {
          db.close();
        }
      };
      // Fixture only: bypass the writer's connection-local triggers to create actual index drift.
      const raw = new Database(store);
      try {
        raw.run(
          "UPDATE records SET value=json_set(value,'$.content.body','recoverycanary') WHERE key='note-active'",
        );
      } finally {
        raw.close();
      }
      const before = readRows();
      const ids = async (query: string) =>
        (
          await privateCall(bound, cwd, "search", { action: "search", query })
        ).ok.items.map((item: { id: string }) => item.id);
      assert.deepEqual(await ids("recoverycanary"), []);
      assert.equal(
        (
          await beginRepair(
            {
              ...bound,
              HARMONY_PERMISSION_RULES: env(home, cwd).HARMONY_PERMISSION_RULES,
            },
            cwd,
          )
        ).error.code,
        "knowledge_denied",
      );
      assert.equal(
        (await privateCall(bound, cwd, "cleanup", { action: "rebuild_search" }))
          .error.code,
        "knowledge_confirmation_required",
      );
      assert.deepEqual(await ids("recoverycanary"), []);

      const child = spawn(
        process.execPath,
        [
          piCli!,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
      const lines = createInterface({ input: child.stdout });
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      const prompt = (id: string) =>
        send({
          type: "prompt",
          id,
          message: "/harmony knowledge cleanup rebuild-search",
        });
      let choices = 0,
        seen = false,
        stale = false;
      try {
        prompt("cancel");
        for await (const line of lines) {
          assert.doesNotMatch(line, /recoverycanary|hiddencanary/);
          const event = JSON.parse(line);
          if (event.type !== "extension_ui_request") continue;
          if (event.method === "select") {
            const option = event.options?.at(-1);
            if (option === "Next page") {
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
              continue;
            }
            assert.equal(option, "Rebuild the search index");
            choices++;
            assert.deepEqual(await ids("recoverycanary"), []);
            if (choices === 2) {
              // Keep the same records and revisions but replace the reviewed DB inode.
              const old = join(dir, "original.sqlite3");
              await rename(store, old);
              await copyFile(old, store);
              await chmod(store, 0o600);
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: choices === 1 ? "Cancel" : option,
            });
            if (choices === 1) prompt("replace");
          }
          if (
            event.method === "notify" &&
            line.includes("The Knowledge database changed")
          ) {
            stale = true;
            prompt("confirm");
          }
          if (
            event.method === "notify" &&
            line.includes("Knowledge search index rebuilt and verified")
          ) {
            seen = true;
            break;
          }
        }
      } finally {
        lines.close();
        child.stdin.end();
        await closed;
        clearTimeout(timeout);
      }
      assert.ok(seen && stale);
      assert.equal(choices, 3);
      assert.deepEqual(await ids("recoverycanary"), ["active"]);
      assert.deepEqual(await ids("originalword"), []);
      assert.deepEqual(await ids("hiddencanary"), []);
      assert.deepEqual(readRows(), before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);

for (const method of ["archive", "retire"] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi can ${method} a reviewed note and restore its body and search entry`,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "harmony-note-archive-"));
      const home = join(dir, "home"),
        cwd = join(dir, "project");
      try {
        const config = join(home, ".pi", "harmony");
        await Promise.all([
          mkdir(config, { recursive: true, mode: 0o700 }),
          mkdir(cwd),
        ]);
        await writeFile(
          join(config, "preferences.toml"),
          "version = 1\n[knowledge_retention]\nmax_archived_records = 1\n",
          { mode: 0o600 },
        );
        const environment = env(home, cwd);
        const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
        for (const resource of ["archive", "restore"]) {
          rules.profiles.test.push({
            action: "knowledge.cleanup",
            resource,
            effect: "ask",
          });
        }
        environment.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
        const bound = {
          ...environment,
          HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
        };
        const resource = "note:decision";
        const body = "wintercypress should never be shown during review";
        const created = await privateCall(bound, cwd, "notepad", {
          action: "create",
          id: "decision",
          draft: { title: "Project decision", body },
        });
        const revision = created.ok.revision;
        assert.equal(
          (
            await privateCall(bound, cwd, "cleanup", {
              action: "apply_archive_note",
              resource,
            })
          ).error.code,
          "knowledge_stale",
        );
        const originalReview = await privateCall(bound, cwd, "cleanup", {
          action: "preview_archive_note",
          resource,
        });
        assert.ok(originalReview.ok, JSON.stringify(originalReview));
        await writeFile(
          join(config, "preferences.toml"),
          "version = 1\n[knowledge_retention]\nmax_archived_records = 2\n",
        );
        const staleLimit = await privateCall(
          { ...bound, HARMONY_KNOWLEDGE_APPROVAL: originalReview.ok.token },
          cwd,
          "cleanup",
          { action: "apply_archive_note", resource },
        );
        assert.equal(staleLimit.error.code, "knowledge_stale");
        assert.equal(
          (
            await privateCall(bound, cwd, "notepad", {
              action: "show",
              id: "decision",
            })
          ).ok.summary.revision,
          revision,
        );
        await writeFile(
          join(config, "preferences.toml"),
          "version = 1\n[knowledge_retention]\nmax_archived_records = 1\n",
        );
        assert.equal(
          (
            await privateCall(bound, cwd, "cleanup", {
              action: "preview_archive_note",
              resource: "task:decision",
            })
          ).error.code,
          "knowledge_invalid",
        );
        const denied = structuredClone(rules);
        denied.profiles.test.push({
          action: "knowledge.write",
          resource,
          effect: "deny",
        });
        assert.equal(
          (
            await privateCall(
              { ...bound, HARMONY_PERMISSION_RULES: JSON.stringify(denied) },
              cwd,
              "cleanup",
              { action: "preview_archive_note", resource },
            )
          ).error.code,
          "knowledge_denied",
        );

        const child = spawn(
          process.execPath,
          [
            piCli!,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-session",
            "-e",
            fixture,
            "--provider",
            "knowledge-fixture",
            "--model",
            "fixture",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              ...environment,
              HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
            },
          },
        );
        const closed = once(child, "close");
        const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object) =>
          child.stdin.write(JSON.stringify(value) + "\n");
        const archive = (id: string) =>
          send({
            type: "prompt",
            id,
            message:
              "/harmony knowledge cleanup " +
              method +
              ":" +
              resource +
              (method === "retire" ? ":obsolete" : ""),
          });
        let confirms = 0,
          stale = false,
          archived = false,
          quotaWarning = false;
        try {
          archive("cancel");
          for await (const line of lines) {
            assert.doesNotMatch(line, /wintercypress/);
            const event = JSON.parse(line);
            if (event.type !== "extension_ui_request") continue;
            if (event.method === "select") {
              const option = event.options?.at(-1);
              if (option === "Next page") {
                send({
                  type: "extension_ui_response",
                  id: event.id,
                  value: option,
                });
                continue;
              }
              assert.equal(
                option,
                method === "retire"
                  ? "Retire the reviewed record"
                  : "Archive the reviewed note",
              );
              assert.match(
                line,
                confirms === 2
                  ? /Project decision updated/
                  : /Project decision/,
              );
              confirms++;
              if (confirms === 1) {
                send({
                  type: "extension_ui_response",
                  id: event.id,
                  value: "Cancel",
                });
                archive("stale");
                continue;
              }
              if (confirms === 2) {
                assert.ok(
                  (
                    await privateCall(bound, cwd, "notepad", {
                      action: "edit",
                      id: "decision",
                      expected: revision,
                      draft: { title: "Project decision updated", body },
                    })
                  ).ok,
                );
              }
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
              continue;
            }
            if (event.method !== "notify") continue;
            if (
              line.includes(
                method === "retire"
                  ? "The record or its replacement changed"
                  : "The active note changed or is missing",
              )
            ) {
              stale = true;
              archive("confirm");
            }
            if (
              line.includes(
                method === "retire"
                  ? "Retired note:decision"
                  : "Archived note:decision",
              )
            ) {
              archived = true;
              assert.ok(
                (
                  await privateCall(bound, cwd, "notepad", {
                    action: "create",
                    id: "later",
                    draft: { title: "Next note", body: "active" },
                  })
                ).ok,
              );
              send({
                type: "prompt",
                id: "full",
                message: "/harmony knowledge cleanup archive:note:later",
              });
            }
            if (line.includes("Knowledge archive capacity does not fit")) {
              quotaWarning = true;
              break;
            }
          }
        } finally {
          lines.close();
          child.stdin.end();
          await closed;
          clearTimeout(timeout);
        }
        assert.ok(stale && archived && quotaWarning);
        assert.equal(confirms, 3);
        const listed = await privateCall(bound, cwd, "notepad", {
          action: "list",
        });
        assert.deepEqual(
          listed.ok.items.map((row: { id: string }) => row.id),
          ["later"],
        );
        const query = { action: "search", query: "wintercypress" };
        assert.deepEqual(
          (await privateCall(bound, cwd, "search", query)).ok.items,
          [],
        );
        const review = await privateCall(bound, cwd, "cleanup", {
          action: "preview_restore",
          resource,
        });
        assert.equal(
          review.ok.preview.retirement_reason,
          method === "retire" ? "obsolete" : null,
        );
        assert.ok(
          (
            await privateCall(
              { ...bound, HARMONY_KNOWLEDGE_APPROVAL: review.ok.token },
              cwd,
              "cleanup",
              { action: "restore", resource },
            )
          ).ok,
        );
        const restored = await privateCall(bound, cwd, "notepad", {
          action: "show",
          id: "decision",
        });
        assert.equal(restored.ok.summary.title, "Project decision updated");
        assert.equal(restored.ok.body, body);
        assert.deepEqual(
          (await privateCall(bound, cwd, "search", query)).ok.items.map(
            (item: { id: string }) => item.id,
          ),
          ["decision"],
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi purges an aged archived plan and linked tasks only as a complete group",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-group-purge-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    try {
      await Promise.all([mkdir(home), mkdir(cwd)]);
      const environment = env(home, cwd);
      const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      for (const resource of ["archive", "purge", "purge_group"]) {
        rules.profiles.test.push({
          action: "knowledge.cleanup",
          resource,
          effect: "ask",
        });
      }
      environment.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      const draft = await privateCall(bound, cwd, "plan", {
        action: "create",
        id: "closing",
        draft: { title: "Group fixture", body: "Plan body stays private." },
      });
      const { revision } = draft.ok;
      const approved = await privateCall(
        { ...bound, HARMONY_KNOWLEDGE_APPROVAL: "closing:" + revision },
        cwd,
        "plan",
        { action: "approve", id: "closing", expected: revision },
      );
      for (const id of ["prerequisite", "followup"]) {
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "create",
              id,
              draft: {
                title: id,
                body: "Task body stays private.",
                state: "pending",
                plan: "closing",
                dependencies: id === "followup" ? ["prerequisite"] : [],
              },
            })
          ).ok,
        );
      }
      const plan = { id: "closing", expected: approved.ok.revision };
      const closure = await privateCall(bound, cwd, "plan", {
        ...plan,
        action: "close_preview",
      });
      assert.ok(
        (
          await privateCall(
            { ...bound, HARMONY_KNOWLEDGE_APPROVAL: closure.ok.token },
            cwd,
            "plan",
            { ...plan, action: "close" },
          )
        ).ok,
      );
      const target = { resource: "plan:closing" };
      const previewGroup = { ...target, action: "preview_group_purge" };
      const age = (query: string) => {
        const db = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
        try {
          db.run(query);
        } finally {
          db.close();
        }
      };
      age(
        "UPDATE records SET archived_at_unix=100 WHERE key IN ('plan-closing','task-prerequisite')",
      );
      assert.deepEqual(
        (await privateCall(bound, cwd, "cleanup", previewGroup)).ok.preview
          .items,
        [],
      );
      age("UPDATE records SET archived_at_unix=100 WHERE key='task-followup'");
      const reviewed = await privateCall(bound, cwd, "cleanup", previewGroup);
      assert.deepEqual(
        reviewed.ok.preview.items.map(
          (item: { resource: string }) => item.resource,
        ),
        ["plan:closing", "task:followup", "task:prerequisite"],
      );
      const denied = structuredClone(rules);
      denied.profiles.test.push({
        action: "knowledge.write",
        resource: "task:followup",
        effect: "deny",
      });
      assert.deepEqual(
        (
          await privateCall(
            { ...bound, HARMONY_PERMISSION_RULES: JSON.stringify(denied) },
            cwd,
            "cleanup",
            previewGroup,
          )
        ).ok.preview.items,
        [],
      );
      assert.deepEqual(Object.keys(reviewed.ok), ["preview"]);
      assert.equal(
        (
          await privateCall(bound, cwd, "cleanup", {
            ...target,
            action: "apply_group_purge",
          })
        ).error.code,
        "knowledge_confirmation_required",
      );
      age(
        "UPDATE records SET archived_at_unix=unixepoch() WHERE key='task-followup'",
      );
      assert.deepEqual(
        (await privateCall(bound, cwd, "cleanup", previewGroup)).ok.preview
          .items,
        [],
      );
      assert.equal(
        (await privateCall(bound, cwd, "cleanup", { action: "list_archived" }))
          .ok.items.length,
        3,
      );
      age("UPDATE records SET archived_at_unix=100 WHERE key='task-followup'");

      const child = spawn(
        process.execPath,
        [
          piCli!,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 18000);
      const lines = createInterface({ input: child.stdout });
      const send = (value: object) =>
        child.stdin.write(JSON.stringify(value) + "\n");
      let seen = false,
        shown = "";
      try {
        send({
          type: "prompt",
          id: "group",
          message: "/harmony knowledge cleanup purge-group:plan:closing",
        });
        for await (const line of lines) {
          const event = JSON.parse(line);
          if (event.type !== "extension_ui_request") continue;
          if (event.method === "select") {
            shown += line;
            const option = event.options?.at(-1);
            assert.ok(
              option === "Next page" ||
                option === "Permanently delete reviewed plan group",
            );
            send({
              type: "extension_ui_response",
              id: event.id,
              value: option,
            });
          }
          if (
            event.method === "notify" &&
            line.includes("Permanently deleted 3 archived Knowledge records")
          ) {
            seen = true;
            break;
          }
        }
      } finally {
        lines.close();
        child.stdin.end();
        await closed;
        clearTimeout(timeout);
      }
      assert.ok(seen);
      for (const id of ["plan:closing", "task:followup", "task:prerequisite"])
        assert.ok(shown.includes(id));
      assert.match(shown, /Its approved version will also be deleted/);
      assert.doesNotMatch(
        shown,
        /Plan body stays private|Task body stays private/,
      );
      assert.deepEqual(
        (await privateCall(bound, cwd, "cleanup", { action: "list_archived" }))
          .ok.items,
        [],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  35_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi startup archives only under an explicit cleanup policy",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-startup-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project"),
      fresh = join(dir, "fresh");
    const launch = (
      root: string,
      archive: "allow" | "ask",
      startup: "allow" | "ask",
      deniesRecord = false,
      optIn = true,
    ) => {
      const environment = env(home, root);
      const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      rules.profiles.test.push(
        { action: "knowledge.cleanup", resource: "archive", effect: archive },
        {
          action: "knowledge.cleanup",
          resource: "startup_archive",
          effect: startup,
        },
      );
      if (deniesRecord)
        rules.profiles.test.push({
          action: "knowledge.write",
          resource: "task:zz-finished-127",
          effect: "deny",
        });
      rules.profiles.test.push({
        action: "knowledge.read",
        resource: "list:note",
        effect: "deny",
      });
      return {
        ...environment,
        HARMONY_PERMISSION_RULES: JSON.stringify(rules),
        HARMONY_KNOWLEDGE_STARTUP_ARCHIVE: optIn ? "1" : undefined,
      };
    };
    async function open(
      cwd: string,
      environment: NodeJS.ProcessEnv,
    ): Promise<string[]> {
      const child = spawn(
        process.execPath,
        [
          piCli!,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
      const lines = createInterface({ input: child.stdout });
      const notifications: string[] = [];
      try {
        child.stdin.write(
          JSON.stringify({ type: "get_state", id: "startup-state" }) + "\n",
        );
        for await (const line of lines) {
          const event = JSON.parse(line);
          assert.notEqual(
            event.type === "extension_ui_request" && event.method === "select",
            true,
          );
          if (
            event.type === "extension_ui_request" &&
            event.method === "notify"
          )
            notifications.push(JSON.stringify(event));
          if (event.type === "response" && event.id === "startup-state") {
            assert.equal(event.success, true);
            return notifications;
          }
        }
        throw new Error("Pi did not open the project.");
      } finally {
        lines.close();
        child.stdin.end();
        await closed;
        clearTimeout(timeout);
      }
    }
    try {
      await Promise.all([mkdir(home), mkdir(cwd), mkdir(fresh)]);
      const environment = launch(cwd, "allow", "allow");
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      await open(fresh, launch(fresh, "allow", "allow"));
      assert.ok(!(await readdir(fresh)).includes(".harmony"));
      const bulk = await privateCall(bound, cwd, "plan", {
        action: "create",
        id: "bulk",
        draft: { title: "Bulk plan", body: "Independent fixture" },
      });
      const approved = await privateCall(
        { ...bound, HARMONY_KNOWLEDGE_APPROVAL: "bulk:" + bulk.ok.revision },
        cwd,
        "plan",
        { action: "approve", id: "bulk", expected: bulk.ok.revision },
      );
      const close = {
        action: "close_preview",
        id: "bulk",
        expected: approved.ok.revision,
      };
      for (const [tool, id, state] of [
        ["todo", "finished", "completed"],
        ["todo", "recent", "completed"],
        ["todo", "current", "pending"],
        ["plan", "older", undefined],
        ["notepad", "kept", undefined],
      ] as const) {
        assert.ok(
          (
            await privateCall(bound, cwd, tool, {
              action: "create",
              id,
              draft: {
                title: id,
                body: "synthetic-startup-body",
                ...(state && { state }),
                ...(id === "finished" && { plan: "bulk" }),
              },
            })
          ).ok,
        );
      }
      const db = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
      try {
        db.run(
          "UPDATE records SET value=json_set(value,'$.native.changed_unix',100) WHERE key='plan-older'",
        );
        db.run(
          "UPDATE records SET value=json_set(value,'$.terminal_since_unix',100) WHERE key='task-finished'",
        );
        db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<127)
				INSERT INTO records(domain,project,key,value,revision)
				SELECT domain,project,printf('task-zz-finished-%03d',i),value,lower(hex(randomblob(16)))
				FROM records,n WHERE key='task-finished'`);
        db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<159)
				INSERT INTO records(domain,project,key,value,revision)
				SELECT domain,project,printf('note-fixture-%03d',i),
					json_set(value,'$.content.body','Unrelated note'),lower(hex(randomblob(16)))
				FROM records,n WHERE key='note-kept'`);
        // Harmony installs FTS triggers on its own connections only. Seed
        // index entries for the rows inserted through this fixture connection.
        db.run(`INSERT INTO knowledge_fts(rowid,title,body)
				SELECT id,title,body FROM knowledge_search_content
				WHERE key GLOB 'task-zz-finished-*' OR key GLOB 'note-fixture-*'`);
      } finally {
        db.close();
      }
      const archiveCount = () => {
        const snapshot = new Database(
          join(cwd, ".harmony", "knowledge.sqlite3"),
          { readonly: true },
        );
        try {
          return (
            snapshot
              .query("SELECT count(*) AS count FROM records WHERE archived=1")
              .get() as { count: number }
          ).count;
        } finally {
          snapshot.close();
        }
      };
      const wildcard = { ...launch(cwd, "allow", "allow", false, false) };
      const fallback = JSON.parse(wildcard.HARMONY_PERMISSION_RULES!);
      fallback.profiles.test.push({
        action: "knowledge.cleanup",
        resource: "*",
        effect: "allow",
      });
      wildcard.HARMONY_PERMISSION_RULES = JSON.stringify(fallback);
      assert.equal(
        (
          await privateCall({ ...bound, ...wildcard }, cwd, "cleanup", {
            action: "startup_archive",
          })
        ).error.code,
        "knowledge_denied",
      );
      for (const limited of [
        wildcard,
        launch(cwd, "ask", "allow"),
        launch(cwd, "allow", "ask"),
        launch(cwd, "allow", "allow", true),
      ]) {
        await open(cwd, limited);
        assert.equal(archiveCount(), 0);
      }
      const bulkPreview = await privateCall(bound, cwd, "plan", close);
      assert.equal(bulkPreview.ok.preview.tasks.length, 128);
      const bulkDenied = await privateCall(
        {
          ...bound,
          ...launch(cwd, "allow", "allow", true),
          HARMONY_KNOWLEDGE_APPROVAL: bulkPreview.ok.token,
        },
        cwd,
        "plan",
        { ...close, action: "close" },
      );
      assert.equal(bulkDenied.error.code, "knowledge_denied");
      assert.equal(archiveCount(), 0);
      const manual = await privateCall(bound, cwd, "cleanup", {
        action: "preview",
      });
      assert.equal(manual.ok.preview.archives.length, 129);
      assert.equal(manual.ok.preview.note_capacity_warning, undefined);
      const notices = await open(cwd, environment);
      assert.equal(archiveCount(), 129, JSON.stringify(notices));
      assert.ok(
        notices.some((line) =>
          line.includes("Archived 129 Knowledge records on startup"),
        ),
        JSON.stringify(notices),
      );
      assert.ok(!notices.some((line) => line.includes("Notepad:")));
      assert.equal(archiveCount(), 129);
      const repeat = await open(cwd, environment);
      assert.ok(!repeat.some((line) => line.includes("records on startup")));
      assert.equal(archiveCount(), 129);
      const hits = await privateCall(bound, cwd, "search", {
        action: "search",
        query: "synthetic",
      });
      assert.deepEqual(
        hits.ok.items.map((row: { id: string }) => row.id).sort(),
        ["current", "kept", "recent"],
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi cleanup cancels, refuses a stale review, then restores a confirmed archive",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-cleanup-rpc-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    try {
      await Promise.all([mkdir(home), mkdir(cwd)]);
      const environment = env(home, cwd);
      const policy = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
      policy.profiles.test.push(
        ...["archive", "restore"].map((resource) => ({
          action: "knowledge.cleanup",
          resource,
          effect: "ask",
        })),
      );
      environment.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
      const bound = {
        ...environment,
        HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
      };
      const plan = await privateCall(bound, cwd, "plan", {
        action: "create",
        id: "older",
        draft: { title: "Retire this draft", body: "synthetic-archive-body" },
      });
      const task = await privateCall(bound, cwd, "todo", {
        action: "create",
        id: "finished",
        draft: {
          title: "Check project",
          body: "synthetic-archive-body",
          state: "completed",
        },
      });
      assert.ok(plan.ok && task.ok);
      // Fixture only: set clocks without altering indexed text or content visible to the model.
      const sqlite = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
      try {
        sqlite.run(
          "UPDATE records SET value=json_set(value,'$.native.changed_unix',100) WHERE key='plan-older'",
        );
        sqlite.run(
          "UPDATE records SET value=json_set(value,'$.terminal_since_unix',100) WHERE key='task-finished'",
        );
      } finally {
        sqlite.close();
      }

      const reply = await privateCall(bound, cwd, "cleanup", {
        action: "apply",
      });
      assert.equal(reply.error.code, "knowledge_stale");
      const child = spawn(
        process.execPath,
        [
          piCli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            ...environment,
            HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1",
          },
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
      const send = (msg: object) =>
        child.stdin.write(JSON.stringify(msg) + "\n");
      const prompt = (id: string, action = "cleanup") =>
        send({ type: "prompt", id, message: "/harmony knowledge " + action });
      let phase = 0,
        reviewPage = false,
        stale = false,
        archived = false,
        listed = false,
        restored = false;
      try {
        prompt("cancel");
        for await (const line of lines) {
          assert.doesNotMatch(line, /synthetic-archive-body/);
          const event = parseRpcEvent(line);
          if (
            event?.type === "extension_ui_request" &&
            event.method === "notify"
          ) {
            if (line.includes("cleanup preview changed")) stale = true;
            if (
              line.includes(
                "Archived 1 Knowledge records. Nothing was deleted.",
              )
            )
              archived = true;
            if (line.includes("plan:older ·")) listed = true;
            if (line.includes("Restored plan:older to active Knowledge."))
              restored = true;
          }
          if (
            event?.type === "extension_ui_request" &&
            event.method === "select" &&
            event.id
          ) {
            reviewPage ||= line.includes("task:finished");
            const option = event.options?.at(-1);
            assert.ok(
              option === "Next page" ||
                option === "Archive reviewed records" ||
                option === "Restore reviewed record",
            );
            if (phase === 1 && option === "Archive reviewed records") {
              const changed = await privateCall(bound, cwd, "todo", {
                action: "edit",
                id: "finished",
                expected: task.ok.revision,
                draft: {
                  title: "Reopened",
                  body: "synthetic-archive-body",
                  state: "pending",
                },
              });
              assert.ok(changed.ok);
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value:
                (phase === 0 && option === "Archive reviewed records") ||
                (phase === 3 && option === "Restore reviewed record")
                  ? "Cancel"
                  : option,
            });
          }
          if (event?.type === "response") {
            assert.ok(event.success, event.error);
            if (event.id === "cancel" || event.id === "stale") {
              assert.ok(
                (
                  await privateCall(bound, cwd, "plan", {
                    action: "show",
                    id: "older",
                  })
                ).ok,
              );
              phase++;
              prompt(phase === 1 ? "stale" : "approve");
            } else if (event.id === "approve") {
              assert.ok(
                (
                  await privateCall(bound, cwd, "plan", {
                    action: "show",
                    id: "older",
                  })
                ).error,
              );
              const unreviewed = await privateCall(bound, cwd, "cleanup", {
                action: "restore",
                resource: "plan:older",
              });
              assert.equal(unreviewed.error.code, "knowledge_stale");
              const restricted = structuredClone(policy);
              restricted.profiles.test.push({
                action: "knowledge.read",
                resource: "plan:older",
                effect: "deny",
              });
              const refused = {
                ...bound,
                HARMONY_PERMISSION_RULES: JSON.stringify(restricted),
              };
              assert.deepEqual(
                (
                  await privateCall(refused, cwd, "cleanup", {
                    action: "list_archived",
                  })
                ).ok.items,
                [],
              );
              assert.equal(
                (
                  await privateCall(refused, cwd, "cleanup", {
                    action: "preview_restore",
                    resource: "plan:older",
                  })
                ).error.code,
                "knowledge_denied",
              );
              prompt("list", "archives");
            } else if (event.id === "list") {
              phase = 3;
              prompt("decline-restore", "restore plan:older");
            } else if (event.id === "decline-restore") {
              assert.ok(
                (
                  await privateCall(bound, cwd, "plan", {
                    action: "show",
                    id: "older",
                  })
                ).error,
              );
              phase = 4;
              prompt("approve-restore", "restore plan:older");
            } else if (event.id === "approve-restore") break;
          }
        }
        assert.ok(reviewPage && stale && archived && listed && restored);
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
      const current = await privateCall(bound, cwd, "plan", {
        action: "show",
        id: "older",
      });
      assert.equal(current.ok.draft.body, "synthetic-archive-body");
      assert.notEqual(current.ok.summary.revision, plan.ok.revision);
      const search = await privateCall(bound, cwd, "search", {
        action: "search",
        query: "draft",
      });
      assert.ok(
        search.ok.items.some((item: { id: string }) => item.id === "older"),
      );
      assert.ok(
        (
          await privateCall(bound, cwd, "todo", {
            action: "show",
            id: "finished",
          })
        ).ok,
      );
      const reader = new Database(join(cwd, ".harmony", "knowledge.sqlite3"), {
        readonly: true,
      });
      try {
        const saved = reader
          .query(
            "SELECT archived, archived_at_unix FROM records WHERE key='plan-older'",
          )
          .get() as {
          archived: number;
          archived_at_unix: number | null;
        };
        assert.equal(saved.archived, 0);
        assert.equal(saved.archived_at_unix, null);
      } finally {
        reader.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

for (const action of ["close", "reject", "supersede"] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi can ${action} a plan only after reviewing its exact linked tasks`,
    async () => {
      assert.ok(piCli);
      const cancellation = {
        close: "closure",
        reject: "rejection",
        supersede: "replacement",
      }[action];
      let replacement: { id: string; expected: string } | undefined;
      const archiveRequest = () => ({
        action,
        id: "deliver",
        ...(replacement && { replacement }),
      });
      const dir = await mkdtemp(join(tmpdir(), "harmony-plan-close-rpc-"));
      const home = join(dir, "home"),
        cwd = join(dir, "project");
      let phase = 0;
      let failure: unknown;
      const provider = createServer(async (request, response) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(request)).toString(
            "utf8",
          );
          const body = JSON.parse(raw);
          const previous = JSON.stringify(body.messages.at(-1)?.content);
          const current = phase++;
          assert.doesNotMatch(
            raw,
            /unfinished plan revision fixture|unfinished task fixture|replacement private body fixture|Approved successor/,
          );
          if (current === 1)
            assert.match(
              previous,
              new RegExp(`Plan ${cancellation} cancelled`),
            );
          if (current === 2) assert.match(previous, /knowledge_stale|changed/);
          if (current === 3) {
            assert.match(previous, /archived_tasks/);
            assert.match(previous, /unfinished_tasks/);
            assert.ok(previous.includes(action));
          }
          const frame = (delta: object, finish_reason: string | null) =>
            "data: " +
            JSON.stringify({
              id: "close-fixture",
              object: "chat.completion.chunk",
              model: "fixture",
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n";
          const delta =
            current < 3
              ? {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "close-" + current,
                      type: "function",
                      function: {
                        name: "harmony_plan",
                        arguments: JSON.stringify({
                          ...archiveRequest(),
                          expected,
                        }),
                      },
                    },
                  ],
                }
              : { role: "assistant", content: "Fixture finished." };
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.end(
            frame(delta, null) +
              frame({}, current < 3 ? "tool_calls" : "stop") +
              "data: [DONE]\n\n",
          );
        } catch (error) {
          failure ??= error;
          response.writeHead(500).end();
        }
      });
      let expected = "";
      try {
        await Promise.all([mkdir(home), mkdir(cwd)]);
        const environment = env(home, cwd);
        const rules = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
        for (const resource of ["archive", "restore"]) {
          rules.profiles.test.push({
            action: "knowledge.cleanup",
            resource,
            effect: "ask",
          });
        }
        environment.HARMONY_PERMISSION_RULES = JSON.stringify(rules);
        const bound = {
          ...environment,
          HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd),
        };
        const created = await privateCall(bound, cwd, "plan", {
          action: "create",
          id: "deliver",
          draft: { title: "Delivery", body: "approved baseline fixture" },
        });
        const createRevision = created.ok.revision;
        expected = createRevision;
        if (action !== "reject") {
          const draftDenied = await privateCall(bound, cwd, "plan", {
            ...archiveRequest(),
            action: "close_preview",
            expected,
          });
          assert.equal(draftDenied.error.code, "knowledge_plan_not_approved");
          const approved = await privateCall(
            {
              ...bound,
              HARMONY_KNOWLEDGE_APPROVAL: "deliver:" + createRevision,
            },
            cwd,
            "plan",
            { action: "approve", id: "deliver", expected: createRevision },
          );
          const current = await privateCall(bound, cwd, "plan", {
            action: "revise",
            id: "deliver",
            expected: approved.ok.revision,
            draft: {
              title: "Delivery revised",
              body: "unfinished plan revision fixture",
            },
          });
          expected = current.ok.revision;
          const rejectDenied = await privateCall(bound, cwd, "plan", {
            ...archiveRequest(),
            action: "reject_preview",
            expected,
          });
          assert.equal(
            rejectDenied.error.code,
            "knowledge_plan_already_approved",
          );
        }
        const successorDraft = {
          title: "Approved successor",
          body: "replacement private body fixture",
        };
        const approveSuccessor = async (revision: string) => {
          const approved = await privateCall(
            { ...bound, HARMONY_KNOWLEDGE_APPROVAL: "successor:" + revision },
            cwd,
            "plan",
            { action: "approve", id: "successor", expected: revision },
          );
          assert.ok(approved.ok);
          return { id: "successor", expected: approved.ok.revision };
        };
        if (action === "supersede") {
          const successor = await privateCall(bound, cwd, "plan", {
            action: "create",
            id: "successor",
            draft: successorDraft,
          });
          replacement = { id: "successor", expected: successor.ok.revision };
          const preview = () => ({
            ...archiveRequest(),
            expected,
            action: "supersede_preview",
          });
          assert.equal(
            (await privateCall(bound, cwd, "plan", preview())).error.code,
            "knowledge_replacement_not_approved",
          );
          assert.ok(
            (
              await privateCall(bound, cwd, "plan", {
                ...preview(),
                replacement: { id: "deliver", expected },
              })
            ).error,
          );
          replacement = await approveSuccessor(replacement.expected);
          const unreadable = structuredClone(rules);
          unreadable.profiles.test.push({
            action: "knowledge.read",
            resource: "plan:successor",
            effect: "deny",
          });
          assert.equal(
            (
              await privateCall(
                {
                  ...bound,
                  HARMONY_PERMISSION_RULES: JSON.stringify(unreadable),
                },
                cwd,
                "plan",
                preview(),
              )
            ).error.code,
            "knowledge_denied",
          );
        }

        const pending = {
          title: "Follow-up",
          body: "unfinished task fixture",
          state: "pending",
          plan: "deliver",
        };
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "create",
              id: "follow-up",
              draft: pending,
            })
          ).ok,
        );
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "create",
              id: "done",
              draft: {
                ...pending,
                title: "Already checked",
                state: "completed",
              },
            })
          ).ok,
        );
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "create",
              id: "unrelated",
              draft: { ...pending, title: "Another task", plan: null },
            })
          ).ok,
        );
        assert.equal(
          (
            await privateCall(bound, cwd, "plan", {
              ...archiveRequest(),
              expected,
            })
          ).error.code,
          "knowledge_stale",
        );
        const denied = structuredClone(rules);
        denied.profiles.test.push({
          action: "knowledge.read",
          resource: "task:follow-up",
          effect: "deny",
        });
        assert.equal(
          (
            await privateCall(
              { ...bound, HARMONY_PERMISSION_RULES: JSON.stringify(denied) },
              cwd,
              "plan",
              { ...archiveRequest(), expected, action: `${action}_preview` },
            )
          ).error.code,
          "knowledge_denied",
        );
        await new Promise<void>((resolve) =>
          provider.listen(0, "127.0.0.1", resolve),
        );
        const address = provider.address();
        assert.ok(address && typeof address === "object");
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-mcp",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-session",
            "-e",
            fixture,
            "--provider",
            "knowledge-fixture",
            "--model",
            "fixture",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              ...environment,
              HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
            },
          },
        );
        const closed = once(child, "close");
        const timer = setTimeout(() => child.kill("SIGKILL"), 22000);
        const lines = createInterface({ input: child.stdout });
        const send = (msg: object) =>
          child.stdin.write(JSON.stringify(msg) + "\n");
        const confirmOption =
          { close: "Close", reject: "Reject", supersede: "Replace" }[action] +
          " and archive reviewed records";
        let finalChoices = 0,
          sawPending = false,
          sawUnapproved = false,
          sawReplacement = false,
          settled = false;
        try {
          send({
            type: "prompt",
            id: "close",
            message:
              "Exercise the operator review of the selected project plan.",
          });
          for await (const line of lines) {
            if (failure) throw failure;
            const event = parseRpcEvent(line);
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
            if (
              event?.type !== "extension_ui_request" ||
              event.method !== "select" ||
              !event.id
            )
              continue;
            sawPending ||=
              line.includes("task:follow-up") && line.includes("pending");
            sawUnapproved ||= line.includes(
              action === "reject"
                ? "no approved baseline"
                : "archived, not approved",
            );
            sawReplacement ||=
              line.includes("plan:successor") &&
              line.includes("Approved successor");
            const option = event.options?.at(-1);
            assert.ok(option === "Next page" || option === confirmOption);
            if (option === "Next page") {
              send({
                type: "extension_ui_response",
                id: event.id,
                value: option,
              });
              continue;
            }
            finalChoices++;
            assert.ok(
              (
                await privateCall(bound, cwd, "plan", {
                  action: "show",
                  id: "deliver",
                })
              ).ok,
            );
            assert.ok(
              (
                await privateCall(bound, cwd, "todo", {
                  action: "show",
                  id: "follow-up",
                })
              ).ok,
            );
            if (finalChoices === 2) {
              if (replacement) {
                const revised = await privateCall(bound, cwd, "plan", {
                  action: "revise",
                  id: replacement.id,
                  expected: replacement.expected,
                  draft: {
                    ...successorDraft,
                    body: successorDraft.body + " updated",
                  },
                });
                replacement = await approveSuccessor(revised.ok.revision);
              } else {
                assert.ok(
                  (
                    await privateCall(bound, cwd, "todo", {
                      action: "create",
                      id: "late",
                      draft: { ...pending, title: "Added during review" },
                    })
                  ).ok,
                );
              }
            }
            send({
              type: "extension_ui_response",
              id: event.id,
              value: finalChoices === 1 ? "Cancel" : option,
            });
          }
          if (failure) throw failure;
          assert.ok(settled && sawPending && sawUnapproved);
          if (action === "supersede") assert.ok(sawReplacement);
          assert.equal(finalChoices, 3);
          assert.equal(phase, 4);
        } finally {
          clearTimeout(timer);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        assert.ok(
          (
            await privateCall(bound, cwd, "todo", {
              action: "show",
              id: "unrelated",
            })
          ).ok,
        );
        const archives = await privateCall(bound, cwd, "cleanup", {
          action: "list_archived",
        });
        assert.deepEqual(
          archives.ok.items.map((row: { resource: string }) => row.resource),
          [
            "plan:deliver",
            "task:done",
            "task:follow-up",
            ...(replacement ? [] : ["task:late"]),
          ],
        );
        if (replacement) {
          const active = await privateCall(bound, cwd, "plan", {
            action: "show",
            id: replacement.id,
          });
          assert.equal(active.ok.summary.revision, replacement.expected);
          const progress = await privateCall(bound, cwd, "plan", {
            action: "progress",
            id: replacement.id,
          });
          assert.ok(progress.ok);
        }
        const restore = await privateCall(bound, cwd, "cleanup", {
          action: "preview_restore",
          resource: "plan:deliver",
        });
        assert.ok(
          (
            await privateCall(
              { ...bound, HARMONY_KNOWLEDGE_APPROVAL: restore.ok.token },
              cwd,
              "cleanup",
              { action: "restore", resource: "plan:deliver" },
            )
          ).ok,
        );
        const restored = await privateCall(bound, cwd, "plan", {
          action: "show",
          id: "deliver",
          version: action === "reject" ? "latest" : "approved",
        });
        assert.equal(restored.ok.draft.body, "approved baseline fixture");
        if (action === "reject") {
          assert.equal(restored.ok.summary.state, "draft");
          assert.equal(restored.ok.summary.approved_revision, null);
        }
        const task = await privateCall(bound, cwd, "cleanup", {
          action: "preview_restore",
          resource: "task:follow-up",
        });
        assert.ok(
          (
            await privateCall(
              { ...bound, HARMONY_KNOWLEDGE_APPROVAL: task.ok.token },
              cwd,
              "cleanup",
              { action: "restore", resource: "task:follow-up" },
            )
          ).ok,
        );
        assert.equal(
          (
            await privateCall(bound, cwd, "todo", {
              action: "show",
              id: "follow-up",
            })
          ).ok.summary.state,
          "pending",
        );
      } finally {
        provider.close();
        provider.closeAllConnections();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

test("Knowledge retirement pins a replacement, removes pinned context and never rewires Todo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-retirement-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const base = env(home, cwd);
    const policy = JSON.parse(base.HARMONY_PERMISSION_RULES!);
    for (const resource of ["archive", "restore"])
      policy.profiles.test.push({
        action: "knowledge.cleanup",
        resource,
        effect: "ask",
      });
    base.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
    base.HARMONY_KNOWLEDGE_SCOPE = await scope(base, cwd);
    assert.ok(
      (
        await privateCall(base, cwd, "plan", {
          action: "create",
          id: "pilot",
          draft: {
            title: "Retirement pilot",
            body: "Synthetic plan with linked tasks.",
          },
        })
      ).ok,
    );
    const todo = (params: object) => privateCall(base, cwd, "todo", params);
    const cleanup = (params: object, token?: string) =>
      privateCall(
        token ? { ...base, HARMONY_KNOWLEDGE_APPROVAL: token } : base,
        cwd,
        "cleanup",
        params,
      );
    const old = await todo({
      action: "create",
      id: "old",
      draft: {
        title: "Original",
        body: "Synthetic winterelm proof",
        state: "completed",
        plan: "pilot",
      },
    });
    const next = await todo({
      action: "create",
      id: "new",
      draft: {
        title: "Replacement",
        body: "Synthetic new evidence",
        state: "completed",
        plan: "pilot",
      },
    });
    const upon = {
      title: "Dependent",
      body: "Follow the current task.",
      state: "pending",
      plan: "pilot",
      dependencies: ["old"],
    };
    assert.ok(
      (await todo({ action: "create", id: "dependent", draft: upon })).ok,
    );
    assert.equal(
      (await todo({ action: "show", id: "dependent" })).ok.summary.ready,
      true,
    );

    const request = {
      resource: "task:old",
      reason: "superseded",
      replacement: "task:new",
    };
    const preview = () => cleanup({ action: "preview_retire", ...request });
    const apply = (token?: string) =>
      cleanup({ action: "apply_retire", ...request }, token);
    const reviewed = await preview();
    assert.ok(reviewed.ok, JSON.stringify(reviewed));
    assert.equal((await apply()).error.code, "knowledge_stale");
    assert.ok(
      (
        await todo({
          action: "edit",
          id: "new",
          expected: next.ok.revision,
          draft: {
            title: "Updated replacement",
            body: "Synthetic evidence changed",
            state: "completed",
            plan: "pilot",
          },
        })
      ).ok,
    );
    assert.equal(
      (await apply(reviewed.ok.token)).error.code,
      "knowledge_stale",
    );
    assert.equal(
      (await todo({ action: "show", id: "old" })).ok.summary.revision,
      old.ok.revision,
    );

    const fresh = await preview();
    assert.ok((await apply(fresh.ok.token)).ok);
    const active = await todo({ action: "list" });
    assert.deepEqual(
      active.ok.items.map((item: { id: string }) => item.id),
      ["dependent", "new"],
    );
    assert.equal(
      (await todo({ action: "show", id: "dependent" })).ok.summary.ready,
      false,
      "a completed replacement does not satisfy the retired prerequisite",
    );
    assert.deepEqual(
      (
        await privateCall(base, cwd, "search", {
          action: "search",
          query: "winterelm",
        })
      ).ok.items,
      [],
    );
    const delegate = {
      ...base,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent: "worker",
        read: ["task:old", "plan:pilot"],
        write: [],
        limits: {},
      }),
    };
    assert.equal(
      (
        await privateCall(delegate, cwd, "evidence", {
          action: "summarize",
          checks: [{ resource: "task:old", revision: old.ok.revision }],
        })
      ).error.code,
      "knowledge_evidence_stale",
    );
    const review = await cleanup({
      action: "preview_restore",
      resource: request.resource,
    });
    assert.ok(review.ok, JSON.stringify(review));
    assert.equal(review.ok.preview.retirement_reason, "superseded");
    assert.equal(review.ok.preview.replacement, "task:new");
    const concealed = structuredClone(policy);
    concealed.hard_deny = [
      { action: "knowledge.read", resource: "task:new", effect: "deny" },
    ];
    const scopedReview = await privateCall(
      { ...base, HARMONY_PERMISSION_RULES: JSON.stringify(concealed) },
      cwd,
      "cleanup",
      { action: "preview_restore", resource: request.resource },
    );
    assert.equal(scopedReview.ok.preview.replacement, null);
    assert.ok(
      (
        await cleanup(
          { action: "restore", resource: request.resource },
          review.ok.token,
        )
      ).ok,
    );
    const restored = await todo({ action: "show", id: "old" });
    assert.equal(restored.ok.summary.state, "completed");
    assert.equal(restored.ok.body, "Synthetic winterelm proof");
    assert.equal(
      (await todo({ action: "show", id: "dependent" })).ok.summary.ready,
      true,
    );
    assert.deepEqual(
      (
        await privateCall(base, cwd, "search", {
          action: "search",
          query: "winterelm",
        })
      ).ok.items.map((item: { id: string }) => item.id),
      ["old"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi saves reviewed free-text observations to Notepad without prompting a model",
  async () => {
    assert.ok(piCli);
    const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-observation-"));
    const home = join(dir, "home"),
      cwd = join(dir, "project"),
      sessions = join(dir, "sessions");
    let providerCalls = 0;
    const provider = createServer((_req, res) => {
      providerCalls++;
      res.writeHead(500).end();
    });
    try {
      await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
      await new Promise<void>((resolve) =>
        provider.listen(0, "127.0.0.1", resolve),
      );
      const address = provider.address();
      assert.ok(address && typeof address === "object");
      const base = env(home, cwd);
      const policy = JSON.parse(base.HARMONY_PERMISSION_RULES!);
      policy.hard_deny = [
        { action: "knowledge.write", resource: "note:denied", effect: "deny" },
      ];
      base.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
      const bound = {
        ...base,
        HARMONY_KNOWLEDGE_SCOPE: await scope(base, cwd),
      };
      const child = spawn(
        process.execPath,
        [
          piCli,
          "--mode",
          "rpc",
          "--session-dir",
          sessions,
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "-e",
          fixture,
          "--provider",
          "knowledge-fixture",
          "--model",
          "fixture",
        ],
        {
          cwd,
          env: {
            ...base,
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1`,
          },
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const close = once(child, "close");
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 16_000);
      const lines = createInterface({ input: child.stdout });
      const send = (data: object) =>
        child.stdin.write(JSON.stringify(data) + "\n");
      const stages = ["cancelled", "accepted", "accepted", "denied"];
      const body =
        "Cold startup is slower.\n\nThe traced bottleneck was birchcache.";
      let stage = 0,
        ready = false,
        reviewed = false;
      const notices: string[] = [];
      try {
        send({ id: "ready", type: "get_state" });
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (
            event?.type === "response" &&
            (event.id === "ready" || event.id === "observe")
          ) {
            assert.ok(event.success, event.error);
            if (ready) stage++;
            ready = true;
            const id = stages[stage];
            if (!id) break;
            send({
              type: "prompt",
              id: "observe",
              message: "/harmony knowledge observe " + id,
            });
          }
          if (event?.type !== "extension_ui_request") continue;
          if (event.method === "input" || event.method === "editor") {
            send({
              type: "extension_ui_response",
              id: event.id,
              value:
                event.method === "input"
                  ? "Startup benchmark"
                  : stage === 2
                    ? "A competing value."
                    : body,
            });
          } else if (event.method === "select") {
            reviewed ||= line.includes("birchcache");
            const selected =
              stages[stage] === "cancelled" ? "Cancel" : event.options?.at(-1);
            assert.ok(
              selected &&
                ["Next page", "Cancel", "Save observation"].includes(selected),
            );
            send({
              type: "extension_ui_response",
              id: event.id,
              value: selected,
            });
          } else if (event.method === "notify") notices.push(line);
        }
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        child.kill();
        await close;
      }
      assert.equal(stage, stages.length);
      assert.ok(
        reviewed,
        "the entered prose was visible in the operator review",
      );
      assert.equal(providerCalls, 0);
      assert.match(notices.join("\n"), /Observation saved as note:accepted/);
      assert.match(notices.join("\n"), /Nothing was overwritten/);
      assert.match(notices.join("\n"), /Knowledge write permission/);
      const note = await privateCall(bound, cwd, "notepad", {
        action: "show",
        id: "accepted",
      });
      assert.equal(note.ok.body, body);
      for (const id of ["cancelled", "denied"]) {
        assert.equal(
          (await privateCall(bound, cwd, "notepad", { action: "show", id }))
            .error.code,
          "notepad_missing",
        );
      }
      const hits = await privateCall(bound, cwd, "search", {
        action: "search",
        query: "birchcache",
      });
      assert.deepEqual(
        hits.ok.items.map((item: { id: string }) => item.id),
        ["accepted"],
      );
      const journals = await Promise.all(
        (await readdir(sessions))
          .filter((file) => file.endsWith(".jsonl"))
          .map((file) => readFile(join(sessions, file), "utf8")),
      );
      assert.doesNotMatch(journals.join("\n"), /birchcache|A competing value/);
      assert.deepEqual(
        (await new MemoryClient(harmonyBin, home).snapshot()).index,
        [],
      );
    } finally {
      provider.closeAllConnections();
      if (provider.listening)
        await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test("private Knowledge overview does not create storage or count denied records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-overview-"));
  try {
    const home = join(dir, "home"),
      cwd = join(dir, "project");
    await Promise.all([mkdir(home), mkdir(cwd)]);
    const environment = env(home, cwd);
    environment.HARMONY_KNOWLEDGE_SCOPE = await scope(environment, cwd);
    const overview = (context = environment, params = { action: "overview" }) =>
      privateCall(context, cwd, "overview", params);
    const zero = {
      plans: { draft: 0, approved: 0, revision_pending: 0 },
      tasks: { pending: 0, in_progress: 0, completed: 0, cancelled: 0 },
      notes: 0,
      archived: { plans: 0, tasks: 0, notes: 0 },
    };
    assert.deepEqual(await overview(), { ok: zero });
    assert.deepEqual(await readdir(cwd), []);
    const draft = { title: "Fixture", body: "PRIVATE_NOT_FOR_OVERVIEW" };
    for (const id of ["visible", "hidden"]) {
      assert.ok(
        (
          await privateCall(environment, cwd, "notepad", {
            action: "create",
            id,
            draft,
          })
        ).ok,
      );
    }
    assert.ok(
      (
        await privateCall(environment, cwd, "plan", {
          action: "create",
          id: "draft",
          draft,
        })
      ).ok,
    );
    assert.ok(
      (
        await privateCall(environment, cwd, "todo", {
          action: "create",
          id: "active",
          draft: { ...draft, state: "in_progress" },
        })
      ).ok,
    );
    const allowed = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
    allowed.profiles.test.push(
      { action: "knowledge.read", resource: "note:hidden", effect: "deny" },
      { action: "knowledge.read", resource: "list:plan", effect: "deny" },
    );
    const restricted = {
      ...environment,
      HARMONY_PERMISSION_RULES: JSON.stringify(allowed),
    };
    const counted = await overview(restricted);
    assert.deepEqual(counted, {
      ok: { ...zero, notes: 1, tasks: { ...zero.tasks, in_progress: 1 } },
    });
    assert.doesNotMatch(
      JSON.stringify(counted),
      /PRIVATE_NOT_FOR_OVERVIEW|visible|hidden/u,
    );
    const delegated = {
      ...environment,
      HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
        agent: "fixture",
        limits: { deny: [] },
        read: ["note:visible"],
        write: [],
      }),
    };
    assert.equal((await overview(delegated)).error?.code, "knowledge_denied");
    assert.equal(
      (await overview({ ...environment, HARMONY_KNOWLEDGE_SCOPE: "{}" })).error
        ?.code,
      "knowledge_denied",
    );
    assert.ok((await overview(environment, { action: "invalid" })).error);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
