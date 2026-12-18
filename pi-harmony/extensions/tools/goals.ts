import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGoals } from "../../src/goals/operator.ts";

import { registerHarmonyCommands } from "../../src/commands/router.ts";

export default function (pi: ExtensionAPI): void {
	registerHarmonyCommands(pi, registerGoals(pi));
}
