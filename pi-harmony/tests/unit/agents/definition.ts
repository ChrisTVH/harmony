import assert from "node:assert/strict";
import { test } from "bun:test";
import { secondaryAuthority } from "../../../src/agents/delegation/authority.ts";
import { Value } from "typebox/value";
import {
  AgentId,
  MAX_AGENT_DEFINITION_BYTES,
  parseAgentDefinition,
  requireSecondary,
} from "../../../src/agents/definitions/definition.ts";

const header = (
  role: string,
  name: string,
  description = "Summarize the approved evidence.",
): string =>
  `---\nrole: ${role}\nname: ${name}\ndescription: ${description}\n---\n`;
const secondary =
  header("secondary", "Evidence Reviewer") + "Review only approved snapshots.";
const legacy = secondary.replace(
  "description: Summarize the approved evidence.\n",
  "",
);
const primary =
  header(
    "primary",
    "Project Coordinator",
    "Coordinate reviewed project work.",
  ) + "Plan and review.\n\n- Confirm the outcome.";

test("common agent frontmatter validates both roles and preserves their Markdown instructions", () => {
  assert.deepEqual(
    parseAgentDefinition("evidence-review", secondary.replaceAll("\n", "\r\n")),
    {
      id: "evidence-review",
      role: "secondary",
      name: "Evidence Reviewer",
      description: "Summarize the approved evidence.",
      instructions: "Review only approved snapshots.",
    },
  );
  assert.deepEqual(parseAgentDefinition("coordinator", primary), {
    id: "coordinator",
    role: "primary",
    name: "Project Coordinator",
    description: "Coordinate reviewed project work.",
    instructions: "Plan and review.\n\n- Confirm the outcome.",
  });
  assert.equal(
    requireSecondary(parseAgentDefinition("reviewer", secondary)).role,
    "secondary",
  );
  assert.throws(
    () => requireSecondary(parseAgentDefinition("coordinator", primary)),
    /Only secondary/,
  );
});

test("common agent frontmatter rejects unsupported fields, ambiguous roles and empty bodies", () => {
  for (const contents of [
    header("all", "Both") + "Instructions",
    secondary.replace("role: secondary", "role: secondary\nrole: primary"),
    secondary.replace("name: Evidence Reviewer", "name: First\nname: Second"),
    secondary.replace(
      "name: Evidence Reviewer",
      'name: Evidence Reviewer\npermissions: ["*"]',
    ),
    secondary.replace(
      "name: Evidence Reviewer",
      "name: Evidence Reviewer\npermission_profile: reviewer",
    ),
    secondary.replace(
      "name: Evidence Reviewer",
      "name: Evidence Reviewer\ndeny: []",
    ),
    header("secondary", "") + "Instructions",
    header("secondary", "Invisible\u202e") + "Instructions",
    header("primary", "Coordinator") + " \n \t ",
    secondary + "\0",
  ]) {
    assert.throws(() => parseAgentDefinition("fixture", contents), /agent/);
  }
});

test("description is required for both roles", () => {
  assert.throws(
    () => parseAgentDefinition("reviewer", legacy),
    /require a description/,
  );
  assert.throws(
    () =>
      parseAgentDefinition(
        "coordinator",
        legacy.replace("role: secondary", "role: primary"),
      ),
    /require a description/,
  );
  for (const description of [
    "",
    "   ",
    "x".repeat(161),
    "Bidi\u202e",
    "Next\nline",
    "Tab\tlabel",
    "First\ndescription: Second",
  ]) {
    const input = header("secondary", "Reviewer", description) + "Review.";
    assert.throws(() => parseAgentDefinition("reviewer", input));
  }
  assert.equal(
    parseAgentDefinition(
      "reviewer",
      header("secondary", "Reviewer", "x".repeat(160)) + "Review.",
    ).description.length,
    160,
  );
});

test("agent IDs and definition limits are enforced before accepting instructions", () => {
  for (const invalid of [
    "../fixture",
    "UPPER",
    "reader.md",
    "review_er",
    "reader\n",
    "x".repeat(49),
  ]) {
    assert.equal(Value.Check(AgentId, invalid), false);
    assert.throws(() => parseAgentDefinition(invalid, legacy));
  }
  const prefix = header("secondary", "Revisión");
  const bounded =
    prefix + "x".repeat(MAX_AGENT_DEFINITION_BYTES - Buffer.byteLength(prefix));
  assert.equal(parseAgentDefinition("x".repeat(48), bounded).role, "secondary");
  assert.throws(
    () => parseAgentDefinition("reader", bounded + "é"),
    /Invalid agent definition/,
  );
});

test("agent permission metadata references profiles and only secondaries may add denials", () => {
  const extend = (body: string, fields: string): string =>
    body.replace("\n---\n", "\n" + fields + "\n---\n");
  const parsed = parseAgentDefinition(
    "reviewer",
    extend(
      secondary,
      'permission_profile: review-worker\ndeny: [{"action":"read","resource":"private/*"}]',
    ),
  );
  assert.equal(parsed.permission_profile, "review-worker");
  assert.deepEqual(parsed.deny, [{ action: "read", resource: "private/*" }]);
  assert.deepEqual(
    parseAgentDefinition(
      "reviewer",
      extend(secondary, 'deny: [{"action":"terminal.exec","resource":"*"}]'),
    ).deny,
    [{ action: "terminal.exec", resource: "*" }],
  );
  assert.equal(
    parseAgentDefinition(
      "coordinator",
      extend(primary, "permission_profile: primary"),
    ).permission_profile,
    "primary",
  );
  for (const input of [
    extend(primary, 'deny: [{"action":"*","resource":"*"}]'),
    extend(
      secondary,
      'deny: [{"action":"read","resource":"*","effect":"allow"}]',
    ),
    extend(secondary, 'deny: [{"action":"terminal.unknown","resource":"*"}]'),
    extend(secondary, 'deny: [{"action":"read","resource":"\\n"}]'),
    extend(secondary, "permission_profile: ../reviewer"),
    extend(
      secondary,
      "permission_profile: reviewer\npermission_profile: other",
    ),
    extend(legacy, "permission_profile: reviewer"),
  ]) {
    assert.throws(() => parseAgentDefinition("fixture", input), /agent/i);
  }
});

test("Markdown cannot select a different or unassigned permission profile", () => {
  const ctx = { cwd: "/fixture" };
  const agent = requireSecondary(
    parseAgentDefinition(
      "reviewer",
      secondary.replace("\n---\n", "\npermission_profile: documented\n---\n"),
    ),
  );
  for (const profile of ["different", undefined]) {
    assert.throws(
      () => secondaryAuthority(ctx, agent, profile, "/fixture"),
      /trusted launcher entry/,
    );
  }
  assert.throws(
    () =>
      secondaryAuthority(
        ctx,
        requireSecondary(parseAgentDefinition("reviewer", secondary)),
        "documented",
        "/fixture",
      ),
    /trusted launcher entry/,
  );
  assert.doesNotThrow(() =>
    secondaryAuthority(ctx, agent, "documented", "/fixture"),
  );
});

test("both roles accept bounded generation fields and still require a description", () => {
  const extend = (base: string, fields: string): string =>
    base.replace("\n---\n", "\n" + fields + "\n---\n");
  const settings =
    "model: fixture/local\nthinking: low\ntemperature: 0\ntop_p: 0.8\nmax_steps: 2";
  assert.deepEqual(
    parseAgentDefinition("primary", extend(primary, settings)).generation,
    {
      model: "fixture/local",
      thinking: "low",
      temperature: 0,
      top_p: 0.8,
      max_steps: 2,
    },
  );
  assert.equal(parseAgentDefinition("primary", primary).generation, undefined);
  assert.deepEqual(
    parseAgentDefinition("secondary", extend(secondary, settings)).generation,
    parseAgentDefinition("primary", extend(primary, settings)).generation,
  );
  assert.throws(
    () => parseAgentDefinition("secondary", extend(legacy, settings)),
    /require a description/,
  );
  for (const fields of [
    "model: model-only",
    "model: scheme://site",
    "thinking: default",
    "thinking: high\nthinking: low",
    "top_p: 0",
    "top_p: 1.2",
    "temperature: -0.1",
    "temperature: Infinity",
    "temperature: 2.01",
    "max_steps: 0",
    "max_steps: 129",
    "max_steps: 2.0",
    "max_steps: 2.5",
  ]) {
    assert.throws(
      () => parseAgentDefinition("primary", extend(primary, fields)),
      /agent/i,
    );
  }
});
