import assert from "node:assert/strict";
import { test } from "bun:test";
import { Value } from "typebox/value";
import {
	AgentId, MAX_AGENT_DEFINITION_BYTES, parseAgentDefinition, requireSecondary,
} from "../../../src/agents/definition.ts";

const header = (role: string, name: string, description = "Summarize the approved evidence."): string =>
	`---\nrole: ${role}\nname: ${name}\ndescription: ${description}\n---\n`;
const secondary = header("secondary", "Evidence Reviewer") + "Review only approved snapshots.";
const legacy = secondary.replace("description: Summarize the approved evidence.\n", "");
const primary = header("primary", "Project Coordinator", "Coordinate reviewed project work.") + "Plan and review.\n\n- Confirm the outcome.";

test("common agent frontmatter validates both roles and preserves legacy secondary instructions", () => {
	assert.deepEqual(parseAgentDefinition("evidence-review", secondary.replaceAll("\n", "\r\n")), {
		id: "evidence-review", role: "secondary", name: "Evidence Reviewer", description: "Summarize the approved evidence.", instructions: "Review only approved snapshots.",
	});
	assert.deepEqual(parseAgentDefinition("coordinator", primary), {
		id: "coordinator", role: "primary", name: "Project Coordinator", description: "Coordinate reviewed project work.", instructions: "Plan and review.\n\n- Confirm the outcome.",
	});
	assert.equal(requireSecondary(parseAgentDefinition("reviewer", secondary)).role, "secondary");
	assert.throws(() => requireSecondary(parseAgentDefinition("coordinator", primary)), /Only secondary/);
});

test("common agent frontmatter rejects unsupported fields, ambiguous roles and empty bodies", () => {
	for (const contents of [
		header("all", "Both") + "Instructions",
		secondary.replace("role: secondary", "role: secondary\nrole: primary"),
		secondary.replace("name: Evidence Reviewer", "name: First\nname: Second"),
		secondary.replace("name: Evidence Reviewer", 'name: Evidence Reviewer\npermissions: ["*"]'),
		secondary.replace("name: Evidence Reviewer", "name: Evidence Reviewer\npermission_profile: reviewer"),
		secondary.replace("name: Evidence Reviewer", "name: Evidence Reviewer\ndeny: []"),
		header("secondary", "") + "Instructions",
		header("secondary", "Invisible\u202e") + "Instructions",
		header("primary", "Coordinator") + " \n \t ",
		secondary + "\0",
	]) {
		assert.throws(() => parseAgentDefinition("fixture", contents), /agent/);
	}
});

test("description is required in strict mode and only old secondaries can use compatibility mode", () => {
	assert.throws(() => parseAgentDefinition("reviewer", legacy), /require a description/);
	assert.equal(parseAgentDefinition("reviewer", legacy, "secondary-compatibility").description, null);
	assert.throws(() => parseAgentDefinition("coordinator", legacy.replace("role: secondary", "role: primary"),
		"secondary-compatibility"), /require a description/);
	for (const description of ["", "   ", "x".repeat(161), "Bidi\u202e", "Next\nline", "Tab\tlabel",
		"First\ndescription: Second"]) {
		const input = header("secondary", "Reviewer", description) + "Review.";
		assert.throws(() => parseAgentDefinition("reviewer", input));
		assert.throws(() => parseAgentDefinition("reviewer", input, "secondary-compatibility"));
	}
	assert.equal(parseAgentDefinition("reviewer", header("secondary", "Reviewer", "x".repeat(160)) + "Review.").description.length, 160);
});

test("agent IDs and definition limits are enforced before accepting instructions", () => {
	for (const invalid of ["../fixture", "UPPER", "reader.md", "review_er", "reader\n", "x".repeat(49)]) {
		assert.equal(Value.Check(AgentId, invalid), false);
		assert.throws(() => parseAgentDefinition(invalid, legacy));
	}
	const prefix = header("secondary", "Revisión");
	const bounded = prefix + "x".repeat(MAX_AGENT_DEFINITION_BYTES - Buffer.byteLength(prefix));
	assert.equal(parseAgentDefinition("x".repeat(48), bounded).role, "secondary");
	assert.throws(() => parseAgentDefinition("reader", bounded + "é"), /Invalid agent definition/);
});
