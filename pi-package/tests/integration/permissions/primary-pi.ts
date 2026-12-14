import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInteraction } from "../../../extensions/interaction.ts";
import { planCommands } from "../../../extensions/plan.ts";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import read from "../../../extensions/read.ts";
import status from "../../../extensions/status.ts";

export default function (pi: ExtensionAPI): void {
	const permissions = registerInteraction(pi);
	registerHarmonyCommands(pi, [...permissions, ...planCommands(pi)]);
	read(pi);
	status(pi);
	pi.registerProvider("harmony-primary-fixture", {
		baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
		apiKey: "offline-fixture",
		api: "openai-completions",
		models: [{ id: "local", name: "Fixture", reasoning: false, input: ["text"],
			cost: { input:0, output:0, cacheRead:0, cacheWrite:0 }, contextWindow:8192, maxTokens:1024 }],
	});
}
