import assert from "node:assert/strict";
import { test } from "bun:test";
import { completeCommands, positiveId, type CommandRoute } from "../../../src/commands/router.ts";

const run = async (): Promise<void> => {};
const routes: CommandRoute[] = [
	{ group: "goal", action: "list", description: "List goals", run },
	{ group: "goal", action: "attach", description: "Attach a goal", run, argument: {
		usage: "ID", required: true, valid: positiveId, async choices() {
			return [{ value: "12", label: "#12", description: "open" }, { value: "3", label: "#3" }];
		},
	} },
	{ group: "terminal", action: "stop", description: "Stop a job", run, argument: {
		usage: "[job number]", valid: positiveId, choices: () => [{ value: "2", label: "#2" }],
	} },
];

test("Harmony completes entire argument prefixes, groups, actions and live IDs", async () => {
	assert.deepEqual(await completeCommands(routes, "go"), [{ value: "goal ", label: "goal" }]);
	assert.deepEqual(await completeCommands(routes, "goal a"), [{
		value: "goal attach ", label: "attach", description: "Attach a goal",
	}]);
	assert.deepEqual(await completeCommands(routes, "goal attach 1"), [{
		value: "goal attach 12", label: "#12", description: "open",
	}]);
	assert.deepEqual(await completeCommands(routes, "terminal stop "), [{ value: "terminal stop 2", label: "#2" }]);
	for (const prefix of ["goal attach 1 ", "goal attach +", "goal\nattach", "goal attach 01", "goal list ", "plan ", "a".repeat(257)]) {
		assert.equal(await completeCommands(routes, prefix), null, prefix);
	}
	assert.ok(positiveId("2"));
	assert.ok(!positiveId("9007199254740993"));
});
