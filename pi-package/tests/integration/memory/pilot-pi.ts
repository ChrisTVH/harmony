import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { registerMemory } from "../../../extensions/memory.ts";

export default function (pi: ExtensionAPI): void {
	registerHarmonyCommands(pi, registerMemory(pi));
	pi.registerProvider("memory-fixture", {
		baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "", apiKey: "fixture", api: "openai-completions",
		models: [{ id: "fixture", name: "Memory fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	});
}
