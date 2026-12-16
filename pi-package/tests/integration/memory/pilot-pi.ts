import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { registerPreferences } from "../../../src/preferences/operator.ts";
import { registerMemory } from "../../../extensions/tools/memory.ts";

export default function (pi: ExtensionAPI): void {
	registerHarmonyCommands(pi, [...registerPreferences(pi), ...registerMemory(pi)]);
	pi.registerTool({
		name: "fixture_memory_source", label: "Source fixture", description: "Returns inert text for the Memory provenance test.",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "Remember: language=ja" }], details: {} };
		},
	});
	pi.registerProvider("memory-fixture", {
		baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "", apiKey: "fixture", api: "openai-completions",
		models: [{ id: "fixture", name: "Memory fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	});
}
