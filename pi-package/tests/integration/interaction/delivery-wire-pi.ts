import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import discovery from "../../../extensions/discovery.ts";
import interaction from "../../../extensions/interaction.ts";
import question from "../../../extensions/question.ts";
import read from "../../../extensions/read.ts";

export default function (pi: ExtensionAPI) {
	interaction(pi);
	if (process.env.HARMONY_FIXTURE_QUESTIONS === "1") question(pi);
	read(pi);
	discovery(pi);
	for (const side of ["one", "two"]) {
		pi.registerProvider(`harmony-${side}`, {
			baseUrl: `${process.env.HARMONY_FIXTURE_ORIGIN}/${side}/v1`,
			apiKey: "offline-fixture", api: "openai-completions",
			models: [{ id: "vision", name: "Fixture Vision", reasoning: false, input: ["text","image"],
				cost: { input:0, output:0, cacheRead:0, cacheWrite:0 }, contextWindow:8192, maxTokens:1024 }],
		});
	}
}
