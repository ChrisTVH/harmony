import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const skillText = "SYNTHETIC_SKILL_GUIDANCE";
const changedText = "CHANGED_SYNTHETIC_SKILL";
const sibling = "UNASSIGNED_SYNTETHIC_RESOURCE";
const report = "SYNTHETIC_SKILL_REPORT " + skillText;
const tool = "harmony_skill";
const rule = (action: string, resource: string, effect: string) => ({
  action,
  resource,
  effect,
});
const delegate = rule("delegate", "worker", "ask");
const repository = [
  rule("skill", "worksheet", "ask"),
  rule("skill", "private", "allow"),
];
const policy = {
  profile: "primary",
  secondary_baseline: "baseline",
  profiles: {
    primary: [delegate],
    baseline: repository,
    worker: [delegate, ...repository],
  },
};
const profiles = [
  {
    id: "worker",
    files: [],
    question: false,
    skill_ids: ["worksheet"],
    permission_profile: "worker",
  },
];
const answer = (content: string) => ({
  finish_reason: "stop",
  message: { role: "assistant", content },
});
const call = (step: number, id: string) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "skill-" + step,
        type: "function",
        function: { name: tool, arguments: JSON.stringify({ id }) },
      },
    ],
  },
});
const start = {
  action: "start",
  agent: "worker",
  prompt: "Review the assigned skill.",
};
const startFollowup = (session_id: string) => ({
  ...start,
  session_id,
  prompt: "Follow up without loading a skill.",
});

async function seed(agents: string, deny = false): Promise<string> {
  const root = join(agents, "skills");
  await Promise.all(
    ["worksheet", "private"].map((id) =>
      mkdir(join(root, id), { recursive: true }),
    ),
  );
  await Promise.all([
    writeFile(
      join(agents, "worker.md"),
      "---\nrole: secondary\nname: Test worker\ndescription: Review the approved skill.\n" +
        "permission_profile: worker\n" +
        (deny ? 'deny: [{"action":"skill","resource":"worksheet"}]\n' : "") +
        "---\nUse only assigned guidance.",
    ),
    writeFile(join(root, "worksheet", "SKILL.md"), skillText),
    writeFile(join(root, "worksheet", "extra.txt"), sibling),
    writeFile(join(root, "private", "SKILL.md"), sibling),
  ]);
  return join(root, "worksheet", "SKILL.md");
}

test.skipIf(unavailable)(
  "a saved secondary gets only reviewed skill text and does not replay it on follow-up",
  async () => {
    let step = 0;
    let id = "";
    let reviews = 0;
    const result = await runScenario({
      profiles,
      policy,
      skills: true,
      savedEffect: true,
      async prepare({ agents }) {
        await seed(agents);
      },
      async beforeSkillApproval() {
        reviews++;
      },
      workerChoice(raw) {
        const body = JSON.parse(raw);
        const prior =
          step === 1 || step === 2
            ? JSON.parse(body.messages.at(-1).content)
            : undefined;
        assert.doesNotMatch(raw, new RegExp(sibling));
        switch (step++) {
          case 0:
            assert.ok(
              body.tools.some(
                (value: { function: { name: string } }) =>
                  value.function.name === tool,
              ),
            );
            return call(step, "private");
          case 1:
            assert.equal(prior.status, "skill_not_assigned");
            return call(step, "worksheet");
          case 2:
            assert.deepEqual(prior, {
              kind: "untrusted_skill_guidance",
              id: "worksheet",
              text: skillText,
            });
            return answer(report);
          case 3:
            assert.deepEqual(body.messages.slice(1), [
              { role: "user", content: "Follow up without loading a skill." },
            ]);
            assert.doesNotMatch(
              raw,
              /SYNTHETIC_SKILL_GUIDANCE|SYNTHETIC_SKILL_REPORT/u,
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
          return startFollowup(id);
        },
        waitForJob,
        (previous) => {
          assert.match(previous, /Followup verified/u);
        },
      ],
      verify: async (_cwd, sessions) => {
        assert.equal(reviews, 1);
        const root = join(sessions, "children");
        assert.deepEqual(await readdir(root), [id]);
        const first = await readFile(
          join(root, id, "1.completed.jsonl"),
          "utf8",
        );
        assert.match(first, /SYNTHETIC_SKILL_REPORT/u);
        assert.doesNotMatch(
          first,
          /tool_calls|harmony_skill|untrusted_skill_guidance/u,
        );
        const second = await readFile(
          join(root, id, "2.completed.jsonl"),
          "utf8",
        );
        assert.doesNotMatch(second, new RegExp(skillText));
      },
    });
    assert.equal(result.calls, 4);
    assert.equal(result.approvals, 2);
    assert.doesNotMatch(
      result.journal,
      /SYNTHETIC_SKILL_GUIDANCE|SYNTHETIC_SKILL_REPORT/u,
    );
  },
  130_000,
);

for (const changesAt of ["review", "delivery"] as const)
  test.skipIf(unavailable)(
    "changing a skill during " +
      changesAt +
      " withholds the stale content or report",
    async () => {
      let path: string;
      let step = 0;
      const result = await runScenario({
        profiles,
        policy,
        skills: true,
        async prepare({ agents }) {
          path = await seed(agents);
        },
        async beforeSkillApproval() {
          if (changesAt === "review") await writeFile(path, changedText);
        },
        async workerChoice(raw) {
          assert.doesNotMatch(raw, new RegExp(changedText));
          if (step++ === 0) return call(step, "worksheet");
          const prior = JSON.parse(JSON.parse(raw).messages.at(-1).content);
          if (changesAt === "review") {
            assert.equal(prior.status, "skill_changed");
            assert.doesNotMatch(raw, new RegExp(skillText));
            return answer("Change detected.");
          }
          assert.equal(prior.text, skillText);
          await writeFile(path, changedText);
          return answer(report);
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous, raw) => {
            assert.match(
              previous,
              changesAt === "review"
                ? /Change detected/u
                : /operation refused/u,
            );
            assert.doesNotMatch(
              raw,
              /SYNTHETIC_SKILL_REPORT|SYNTHETIC_SKILL_GUIDANCE|CHANGED_SYNTHETIC_SKILL/u,
            );
          },
        ],
      });
      assert.equal(result.calls, 2);
    },
    70_000,
  );

test.skipIf(unavailable)(
  "a secondary frontmatter denial hides Skill despite the launcher assignment",
  async () => {
    const result = await runScenario({
      profiles,
      policy,
      skills: true,
      async prepare({ agents }) {
        await seed(agents, true);
      },
      workerChoice(raw) {
        assert.ok(
          !JSON.parse(raw).tools.some(
            (value: { function: { name: string } }) =>
              value.function.name === tool,
          ),
        );
        return call(1, "worksheet");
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
  70_000,
);
