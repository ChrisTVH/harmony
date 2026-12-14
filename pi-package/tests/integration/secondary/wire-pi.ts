import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import interaction from "../../../extensions/interaction.ts";
import secondary from "../../../extensions/secondary.ts";

export default function (pi: ExtensionAPI): void {
	interaction(pi);
	secondary(pi);
	pi.registerProvider("primary-fixture", {
		baseUrl: process.env.HARMONY_PRIMARY_FIXTURE_ORIGIN ?? "",
		apiKey: "primary-fixture-credential",
		api: "openai-completions",
		models: [{ id: "primary", name: "Fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 1024 }],
	});
}
