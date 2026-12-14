import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import goals from "../../../extensions/goals.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
	goals(pi);
	pi.registerCommand("goal-fixture-switch-branch", {
		async handler(_args, ctx) {
			pi.appendEntry("goal-fixture-branch", { position: "target" });
			const target = ctx.sessionManager.getLeafId();
			assert.ok(target);
			pi.appendEntry("goal-fixture-branch", { position: "current" });
			const result = await ctx.navigateTree(target, { summarize: false });
			assert.equal(result.cancelled, false);
		},
	});
	const server = createServer(async (request, response) => {
		try {
			const body = Buffer.concat(await Array.fromAsync(request)).toString("utf8");
			assert.match(body, /"model":"second"/u);
			assert.match(body, /Check local isolation/u);
			assert.ok(!/PRIVATE verify goal replay|Keep goal data local|commit abc123|\/harmony-goal(?![\w-])|harmony_goal/u.test(body),
				"Local goal details or commands reached the provider");
			const frame = (content: string, finish_reason: string | null): string => "data: " + JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", created: 1, model: "second",
				choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }],
			}) + "\n\n";
			console.log("HARMONY_GOAL_PROVIDER_OK");
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(frame("Verified.", null) + frame("", "stop") + "data: [DONE]\n\n");
		} catch (error) {
			console.error(error);
			response.writeHead(500).end("Unexpected provider request");
		}
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	pi.on("session_shutdown", () => { server.close(); server.closeAllConnections(); });
	pi.registerProvider("harmony-goal-fixture", {
		baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture", api: "openai-completions",
		models: ["first", "second"].map(id => ({ id, name: id, reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 })),
	});
}
