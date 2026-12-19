import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const command = "test ! -e note.txt && printf 'hello from the isolated worker'";
const tools = [
  "harmony_preview_patch",
  "harmony_apply_patch",
  "harmony_exec_command",
];
const patch = (name: string) =>
  "*** Begin Patch\n*** Update File: " +
  name +
  "\n@@\n-Before\n+After\n*** End Patch";
const definitions = (name: string, profile: string) =>
  "---\nrole: secondary\nname: " +
  name +
  "\ndescription: Test bounded secondary effects.\npermission_profile: " +
  profile +
  "\n---\nUse only authorized tools.";
const rule = (action: string, resource: string, effect: string) => ({
  action,
  resource,
  effect,
});
const delegate = rule("delegate", "*", "ask");
const read = rule("read", "*", "allow");
const patchRule = rule("patch.apply", "note.txt", "ask");
const shell = rule("terminal.exec", command, "ask");
const observe = rule("terminal.observe", command, "allow");
const policy = {
  profile: "primary",
  secondary_baseline: "baseline",
  profiles: {
    primary: [
      delegate,
      read,
      patchRule,
      shell,
      rule("patch.syntax", "patch", "allow"),
      rule("terminal.observe", "*", "allow"),
    ],
    baseline: [
      read,
      patchRule,
      shell,
      observe,
      rule("patch.syntax", "patch", "allow"),
    ],
    reviewer: [
      delegate,
      read,
      rule("patch.syntax", "patch", "allow"),
      rule("patch.apply", "*", "deny"),
      rule("terminal.exec", "*", "deny"),
    ],
    implementer: [
      delegate,
      read,
      patchRule,
      shell,
      observe,
      rule("patch.syntax", "patch", "allow"),
    ],
  },
};
const profiles = ["reviewer", "implementer"].map((id) => ({
  id,
  files: [],
  question: false,
  patch_targets: ["note.txt"],
  terminal_commands: [command],
  permission_profile: id,
}));
const answer = (content: string) => ({
  finish_reason: "stop",
  message: { role: "assistant", content },
});
const asCall = (id: number, name: string, args: object) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "affect-" + id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  },
});
const start = (agent: string) => ({
  action: "start",
  agent,
  prompt: "Run the bounded fixture.",
  ephemeral: true,
});
async function prepare({ agents, cwd }: { agents: string; cwd: string }) {
  await Promise.all([
    ...profiles.map(({ id }) =>
      writeFile(join(agents, id + ".md"), definitions(id, id)),
    ),
    writeFile(join(cwd, "note.txt"), "Before\n"),
    writeFile(join(cwd, "other.txt"), "Before\n"),
  ]);
}

test.skipIf(unavailable)(
  "reviewer cannot see or execute Patch or Terminal from the shared catalogue",
  async () => {
    const result = await runScenario({
      effects: true,
      prepare,
      profiles,
      policy,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        assert.ok(
          !body.tools.some((item: { function: { name: string } }) =>
            tools.includes(item.function.name),
          ),
        );
        return asCall(1, "harmony_preview_patch", {
          patchText: patch("note.txt"),
        });
      },
      steps: [
        () => start("reviewer"),
        waitForJob,
        (previous) => {
          assert.match(previous, /operation refused/u);
        },
      ],
      verify: async (cwd) =>
        assert.equal(await readFile(join(cwd, "note.txt"), "utf8"), "Before\n"),
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
  },
  70_000,
);

test.skipIf(unavailable)(
  "saved implementer previews and applies one file, then runs one isolated command after review",
  async () => {
    let step = 0;
    const result = await runScenario({
      effects: true,
      savedEffect: true,
      prepare,
      profiles,
      policy,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        const known = (body.tools ?? []).map(
          (item: { function: { name: string } }) => item.function.name,
        );
        const prior =
          step === 0 ? undefined : JSON.parse(body.messages.at(-1).content);
        switch (step++) {
          case 0:
            for (const name of tools)
              assert.ok(known.includes(name), String(known));
            return asCall(step, "harmony_preview_patch", {
              patchText: patch("other.txt"),
            });
          case 1:
            assert.equal(prior.status, "patch_outside_scope");
            return asCall(step, "harmony_preview_patch", {
              patchText: patch("note.txt"),
            });
          case 2:
            assert.equal(prior.status, "patch_prepared");
            assert.equal(prior.diff, undefined);
            return asCall(step, "harmony_apply_patch", {
              revision: prior.revision,
            });
          case 3:
            assert.equal(prior.status, "patch_applied");
            return asCall(step, "harmony_exec_command", { command });
          case 4:
            assert.equal(prior.kind, "untrusted_isolated_terminal_output");
            assert.equal(prior.output, "hello from the isolated worker");
            assert.equal(prior.exit_code, 0);
            assert.equal(prior.session_id, undefined);
            return answer("Bounded fixture verified.");
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => ({
          action: "start",
          agent: "implementer",
          prompt: "Run the bounded fixture.",
        }),
        waitForJob,
        (previous) => {
          assert.match(
            previous,
            /Bounded fixture verified/u,
            "Unexpected outcome at worker step " + step,
          );
        },
      ],
      verify: async (cwd, sessions) => {
        assert.equal(await readFile(join(cwd, "note.txt"), "utf8"), "After\n");
        assert.equal(
          await readFile(join(cwd, "other.txt"), "utf8"),
          "Before\n",
        );
        const root = join(sessions, "children");
        const [child] = await readdir(root);
        assert.ok(child);
        const journal = await readFile(
          join(root, child, "1.completed.jsonl"),
          "utf8",
        );
        assert.match(journal, /Bounded fixture verified/u);
        assert.doesNotMatch(
          journal,
          /hello from the isolated worker|tool_calls|Begin Patch/u,
        );
      },
    });
    assert.equal(result.calls, 5);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(
      result.journal,
      /Bounded fixture verified|hello from the isolated worker/u,
    );
  },
  70_000,
);

test.skipIf(unavailable)(
  "reviewed secondary Patch preserves a newer file instead of applying a stale revision",
  async () => {
    let step = 0;
    const result = await runScenario({
      effects: true,
      prepare,
      profiles,
      policy,
      beforePatchApproval: (cwd) =>
        writeFile(join(cwd, "note.txt"), "Operator edit\n"),
      workerChoice(raw) {
        const body = JSON.parse(raw);
        const prior =
          step === 0 ? undefined : JSON.parse(body.messages.at(-1).content);
        switch (step++) {
          case 0:
            return asCall(step, "harmony_preview_patch", {
              patchText: patch("note.txt"),
            });
          case 1:
            assert.equal(prior.status, "patch_prepared");
            return asCall(step, "harmony_apply_patch", {
              revision: prior.revision,
            });
          case 2:
            assert.equal(prior.status, "patch_stale");
            return answer("Stale patch blocked.");
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => start("implementer"),
        waitForJob,
        (previous) => {
          assert.match(
            previous,
            /Stale patch blocked/u,
            "Unexpected stale outcome at worker step " + step,
          );
        },
      ],
      verify: async (cwd) =>
        assert.equal(
          await readFile(join(cwd, "note.txt"), "utf8"),
          "Operator edit\n",
        ),
    });
    assert.equal(result.calls, 3);
  },
  85_000,
);

test.skipIf(unavailable)(
  "secondary Patch preview handles are fresh and an older handle cannot apply",
  async () => {
    let step = 0;
    let old = "";
    const result = await runScenario({
      effects: true,
      prepare,
      profiles,
      policy,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        const prior =
          step === 0 ? undefined : JSON.parse(body.messages.at(-1).content);
        switch (step++) {
          case 0:
            return asCall(step, "harmony_preview_patch", {
              patchText: "invalid patch text",
            });
          case 1:
            assert.equal(prior.status, "invalid_patch");
            return asCall(step, "harmony_preview_patch", {
              patchText: patch("note.txt"),
            });
          case 2:
            assert.equal(prior.status, "patch_prepared");
            old = prior.revision;
            return asCall(step, "harmony_preview_patch", {
              patchText: patch("note.txt"),
            });
          case 3:
            assert.equal(prior.status, "patch_prepared");
            assert.notEqual(prior.revision, old);
            return asCall(step, "harmony_apply_patch", { revision: old });
          case 4:
            assert.deepEqual(prior, { status: "patch_revision_not_held" });
            return answer("Previous handle refused.");
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => start("implementer"),
        waitForJob,
        (previous) => {
          assert.match(previous, /Previous handle refused/u);
        },
      ],
      beforePatchApproval: async () =>
        assert.fail("An expired handle must not reach operator review."),
      verify: async (cwd) =>
        assert.equal(await readFile(join(cwd, "note.txt"), "utf8"), "Before\n"),
    });
    assert.equal(result.calls, 5);
  },
  85_000,
);

test.skipIf(unavailable)(
  "secondary Terminal reports withheld output without disclosing process metadata or retrying",
  async () => {
    let step = 0;
    const restricted = {
      ...policy,
      profiles: {
        ...policy.profiles,
        primary: [delegate, read, shell, rule("terminal.observe", "*", "deny")],
      },
    };
    const result = await runScenario({
      effects: true,
      prepare,
      profiles,
      policy: restricted,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        if (step++ === 0)
          return asCall(step, "harmony_exec_command", { command });
        assert.deepEqual(JSON.parse(body.messages.at(-1).content), {
          status: "terminal_output_withheld",
        });
        return answer("The isolated command finished; output was withheld.");
      },
      steps: [
        () => start("implementer"),
        waitForJob,
        (previous) => {
          assert.match(previous, /output was withheld/u);
        },
      ],
    });
    assert.equal(result.calls, 2);
  },
  85_000,
);
