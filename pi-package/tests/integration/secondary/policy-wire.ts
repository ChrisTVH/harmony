import assert from "node:assert/strict";
import { test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

test.skipIf(unavailable)("Pi refuses secondary evidence denied by either policy layer", async () => {
	const secondary = "---\nrole: secondary\nname: Fixture reader\ndescription: Review snapshots.\n";
	const start = (agent: string, files: string[] = []): object =>
		({ action: "start", agent, files, task: "Use only authorized evidence" });
	const denied = (previous: string): void => { assert.match(previous, /secondary operation refused/); };
	const result = await runScenario({
		profiles: [
			{ id: "reader", files: ["private.txt", "inherited.txt", "approved.txt"], question: false, permission_profile: "worker" },
			{ id: "unknown", files: [], question: false, permission_profile: "missing" },
			{ id: "coordinator", files: [], question: false },
		],
		policy: { profile: "primary", profiles: {
			primary: [
				{ action: "delegate", resource: "*", effect: "ask" },
				{ action: "read", resource: "src*", effect: "allow" },
				{ action: "read", resource: "src/inherited.txt", effect: "deny" },
			],
			worker: [
				{ action: "delegate", resource: "reader", effect: "allow" },
				{ action: "read", resource: "src*", effect: "allow" },
			],
		} },
		async prepare({ agents, cwd }) {
			await Promise.all([
				writeFile(join(agents, "reader.md"), secondary + 'permission_profile: worker\ndeny: [{"action":"read","resource":"src/private.txt"}]\n---\nReview.'),
				writeFile(join(agents, "unknown.md"), secondary + "permission_profile: missing\n---\nReview."),
				writeFile(join(agents, "coordinator.md"), secondary.replace("role: secondary", "role: primary") + "---\nCoordinate."),
				writeFile(join(cwd, "approved.txt"), "fixture allowed by both layers"),
				writeFile(join(cwd, "private.txt"), "fixture denied by frontmatter"),
				writeFile(join(cwd, "inherited.txt"), "fixture denied by primary"),
			]);
		},
		worker: () => "Approved report.",
		steps: [
			() => start("reader", ["private.txt"]),
			previous => { denied(previous); return start("reader", ["inherited.txt"]); },
			previous => { denied(previous); return start("unknown"); },
			previous => { denied(previous); return start("coordinator"); },
			previous => { denied(previous); return start("reader", ["approved.txt"]); },
			waitForJob,
			previous => { assert.match(previous, /Approved report/); },
		],
	});
	assert.equal(result.calls, 1);
	assert.equal(result.approvals, 1);
	assert.doesNotMatch(result.journal, /fixture denied by/);
}, 45_000);
