import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSessionDashboard } from "../../../extensions/host/session-dashboard.ts";
import { registerSessionTitles } from "../../../extensions/host/session-titles.ts";
import { registerHarmonyStartupHeader } from "../../../extensions/host/startup-header.ts";

export default async function (pi: ExtensionAPI) {
	const baseUrl = process.env.TITLE_FIXTURE_URL;
	if (!baseUrl) throw new Error("Missing fixture URL");
	const codex = process.env.TITLE_FIXTURE_CODEX === "1";
	// Local fake account selector; this is not a credential for any service.
	const account = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url");
	pi.registerProvider("title-fixture", {
		api: codex ? "openai-codex-responses" : "openai-completions",
		baseUrl, apiKey: codex ? `fixture.${account}.fixture` : "fixture",
		models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
	});
	pi.registerTool({
		name: "title_fixture_tool", label: "Title fixture", description: "Return synthetic test data",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text", text: "SYNTHETIC_TOOL_OUTPUT" },
				{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+r1X8AAAAASUVORK5CYII=" }], details: {} };
		},
	});
	registerHarmonyStartupHeader(pi, () => false, {});
	await registerSessionDashboard(pi);
	registerSessionTitles(pi);
	pi.on("session_start", (_event, ctx) => {
		const mcp = codex && pi.getCommands().some(command => command.name === "mcp");
		ctx.ui.notify(`TITLE_FIXTURE_READY${mcp ? " TITLE_FIXTURE_MCP" : ""}`, "info");
	});
}
