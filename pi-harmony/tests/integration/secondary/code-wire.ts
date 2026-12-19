import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const read = "harmony_read";
const execute = "harmony_execute";
const visible = "beta\nalpha\n";
const privateText = "SYNTHETIC_NEVER_REVIEWED";
const report = "SYNTHETIC_SECONDARY_CODE_REPORT bravo";
const rule = (action: string, resource: string, effect: string) => ({
  action,
  resource,
  effect,
});
const dispatch = rule("delegate", "*", "ask");
const permissions = [
  rule("read", "*", "allow"),
  rule("code.execute", "secondary", "ask"),
];
const policy = {
  profile: "primary",
  secondary_baseline: "workspace",
  profiles: {
    primary: [dispatch, ...permissions],
    workspace: permissions,
    worker: [dispatch, ...permissions],
  },
};
const profiles = [
  {
    id: "worker",
    files: ["note.txt", "other.txt"],
    live_read: true,
    code_mode: true,
    question: false,
    permission_profile: "worker",
  },
];
const start = {
  action: "start",
  agent: "worker",
  prompt: "Summarize the reviewed file with a script.",
};
const program = `
	const nested = ALL_TOOLS.map(item => item.name);
	const prohibited = await Promise.allSettled([
		Promise.resolve().then(() => tools.harmony_read({path: "other.txt"})),
		Promise.resolve().then(() => tools.harmony_status({})),
	]);
	const text = await tools.harmony_read({path: "note.txt"});
	return {nested, rejected: prohibited.map(item => item.status), sorted: text.trim().split("\\n").sort().join(",")};
`;
const call = (id: number, name: string, args: object) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "code-" + id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  },
});
const answer = (content: string) => ({
  finish_reason: "stop",
  message: { role: "assistant", content },
});

async function seed(
  { agents, cwd }: { agents: string; cwd: string },
  deny = false,
) {
  await Promise.all([
    writeFile(join(cwd, "note.txt"), visible),
    writeFile(join(cwd, "other.txt"), privateText),
    writeFile(
      join(agents, "worker.md"),
      "---\nrole: secondary\nname: Worker\ndescription: Review preapproved evidence.\n" +
        "permission_profile: worker\n" +
        (deny
          ? 'deny: [{"action":"code.execute","resource":"secondary"}]\n'
          : "") +
        "---\nUse only approved tools.",
    ),
  ]);
}

test.skipIf(unavailable)(
  "saved secondary Code Mode can read only already approved text and does not replay it",
  async () => {
    let step = 0;
    let id = "";
    const followup = "Summarize without earlier evidence.";
    const result = await runScenario({
      profiles,
      policy,
      codeMode: true,
      savedEffect: true,
      prepare: seed,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        assert.doesNotMatch(raw, new RegExp(privateText));
        const prior =
          step >= 1 && step <= 2
            ? JSON.parse(body.messages.at(-1).content)
            : undefined;
        switch (step++) {
          case 0:
            assert.ok(
              body.tools.some(
                (tool: { function: { name: string } }) =>
                  tool.function.name === execute,
              ),
            );
            return call(step, read, { path: "note.txt" });
          case 1:
            assert.equal(prior.text, visible);
            return call(step, execute, { code: program });
          case 2:
            assert.equal(prior.kind, "untrusted_code_result");
            assert.equal(prior.ok, true, prior.text);
            assert.deepEqual(JSON.parse(prior.text.split("\n").at(-1)), {
              nested: ["harmony_read"],
              rejected: ["rejected", "rejected"],
              sorted: "alpha,beta",
            });
            return answer(report);
          case 3:
            assert.deepEqual(body.messages.slice(1), [
              { role: "user", content: followup },
            ]);
            assert.doesNotMatch(
              raw,
              /SYNTHETIC_SECONDARY_CODE_REPORT|alpha,beta/u,
            );
            return answer("Followup verified.");
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => start,
        (previous) => {
          id = JSON.parse(previous).session_id;
          assert.ok(id);
          return waitForJob(previous);
        },
        (previous) => {
          assert.ok(previous.includes(report), previous);
          return { ...start, session_id: id, prompt: followup };
        },
        waitForJob,
        (previous) => {
          assert.match(previous, /Followup verified/u);
        },
      ],
      verify: async (_cwd, sessions) => {
        const journal = await readFile(
          join(sessions, "children", id, "1.completed.jsonl"),
          "utf8",
        );
        assert.match(journal, /SYNTHETIC_SECONDARY_CODE_REPORT/u);
        assert.doesNotMatch(
          journal,
          /tools\.harmony_read|tool_calls|untrusted_code_result|alpha,beta/u,
        );
      },
    });
    assert.equal(result.calls, 4);
    assert.equal(result.approvals, 2);
    assert.doesNotMatch(
      result.journal,
      /SYNTHETIC_SECONDARY_CODE_REPORT|alpha,beta/u,
    );
  },
  100_000,
);

test.skipIf(unavailable)(
  "changing approved evidence during script review prevents Code Mode disclosure",
  async () => {
    let step = 0;
    const result = await runScenario({
      profiles,
      policy,
      codeMode: true,
      prepare: seed,
      beforeCodeApproval: (cwd) =>
        writeFile(join(cwd, "note.txt"), "New synthetic contents."),
      workerChoice(raw) {
        assert.doesNotMatch(raw, /New synthetic contents/u);
        if (step++ === 0) return call(step, read, { path: "note.txt" });
        assert.equal(step, 2);
        return call(step, execute, { code: program });
      },
      steps: [
        () => ({ ...start, ephemeral: true }),
        waitForJob,
        (previous, raw) => {
          assert.match(previous, /operation refused/u);
          assert.doesNotMatch(raw, /alpha,beta|New synthetic contents/u);
        },
      ],
    });
    assert.equal(result.calls, 2);
  },
  80_000,
);

test.skipIf(unavailable)(
  "a denied secondary cannot invoke Code Mode even if it names the tool",
  async () => {
    const result = await runScenario({
      profiles,
      policy,
      codeMode: true,
      prepare: (paths) => seed(paths, true),
      workerChoice(raw) {
        assert.ok(
          !JSON.parse(raw).tools.some(
            (tool: { function: { name: string } }) =>
              tool.function.name === execute,
          ),
        );
        return call(1, execute, { code: "return 7;" });
      },
      steps: [
        () => ({ ...start, ephemeral: true }),
        waitForJob,
        (previous) => {
          assert.match(previous, /operation refused/u);
        },
      ],
    });
    assert.equal(result.calls, 1);
  },
  75_000,
);
