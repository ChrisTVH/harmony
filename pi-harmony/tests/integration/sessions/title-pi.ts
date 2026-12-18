import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSessionDashboard } from "../../../extensions/host/session-dashboard.ts";
import { registerSessionTitles } from "../../../extensions/host/session-titles.ts";
import { registerHarmonyStartupHeader } from "../../../extensions/host/startup-header.ts";

export default async function (pi: ExtensionAPI) {
	const baseUrl = process.env.TITLE_FIXTURE_URL;
	if (!baseUrl) throw new Error("Missing fixture URL");
	pi.registerProvider("title-fixture", {
		api: "openai-completions", baseUrl, apiKey: "fixture",
		models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	});
	registerHarmonyStartupHeader(pi, () => false, {});
	await registerSessionDashboard(pi);
	registerSessionTitles(pi);
	pi.on("session_start", (_event, ctx) => ctx.ui.notify("TITLE_FIXTURE_READY", "info"));
}
