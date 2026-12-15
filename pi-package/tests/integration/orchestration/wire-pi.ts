import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInteraction } from "../../../extensions/interaction.ts";
import { registerOrchestration } from "../../../extensions/orchestration.ts";

export default function (pi: ExtensionAPI): void {
	registerInteraction(pi);
	registerOrchestration(pi);
	pi.registerProvider("primary-fixture", {
		baseUrl: process.env.HARMONY_PRIMARY_FIXTURE_ORIGIN ?? "",
		apiKey: "root-fixture-credential", api: "openai-completions",
		models: [{ id: "primary", name: "Fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 1024 }],
	});
}
