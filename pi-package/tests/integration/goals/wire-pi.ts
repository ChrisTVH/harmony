import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import goals from "../../../extensions/tools/goals.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
	let complete: Parameters<ExtensionAPI["registerCommand"]>[1]["getArgumentCompletions"];
	goals({
		...pi,
		registerCommand(name, options) {
			if (name === "harmony") complete = options.getArgumentCompletions;
			pi.registerCommand(name, options);
		},
	});
	pi.registerCommand("goal-fixture-suggestions", {
		async handler(expected, ctx) {
			try {
				assert.ok(complete);
				const attach = await complete("goal attach 1");
				const archive = await complete("goal archive 1");
				const show = await complete("goal show 1");
				if (expected === "open") {
					assert.deepEqual(attach, [{ value: "goal attach 1", label: "#1", description: "open" }]);
					assert.equal(archive, null);
					assert.deepEqual(show, [{ value: "goal show 1", label: "#1", description: "open" }]);
				} else if (expected === "completed") {
					assert.equal(attach, null);
					assert.deepEqual(archive, [{ value: "goal archive 1", label: "#1", description: "completed" }]);
				} else {
					assert.equal(attach, null);
					assert.equal(archive, null);
					assert.equal(show, null);
				}
				ctx.ui.notify("Verified scoped goal suggestions.", "info");
			} catch (error) {
				console.error(error);
				ctx.ui.notify("Goal completion fixture failed.", "error");
			}
		},
	});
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
			assert.ok(!/PRIVATE verify goal replay|Keep goal data local|commit abc123|\/harmony goal(?![\w-])|harmony_goal/u.test(body),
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
