import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import interaction from "../../../extensions/interaction.ts";
import sources from "../../../extensions/authorized-sources.ts";

export default function (pi: ExtensionAPI): void {
	interaction(pi);
	sources(pi);
	pi.registerProvider("authority-fixture", {
		baseUrl: process.env.HARMONY_FIXTURE_ORIGIN ?? "",
		apiKey: "fixture",
		api: "openai-completions",
		models: [{ id: "local", name: "Authority fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	});
}
