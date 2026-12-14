import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerWebfetch } from "../../../extensions/webfetch.ts";
import { request } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		try {
			const calls: Array<[string, unknown]> = [];
			let tool: ToolDefinition | undefined;
			let approve = false;
			let previewUrl = "https://example.org/guide";
			let shown = "";
			registerWebfetch({
				registerTool(definition: ToolDefinition) { tool = definition; },
			} as ExtensionAPI, async (operation, _cwd, _signal, options) => {
				calls.push([operation, options?.params]);
				assert.equal(operation, "webfetch.prepare");
				return { url: previewUrl };
			}, async (url) => {
				calls.push(["webfetch.get", { url }]);
				return { url, content_type: "text/plain", text: "Example" };
			});
			const ctx = { cwd: "/tmp", hasUI: true, ui: { async select(title: string, options: string[]) {
				shown = title;
				return approve ? options.at(-1) : options[0];
			} } } as ExtensionContext;
			const execute = (context = ctx) => tool!.execute("fixture", { url: "https://example.org/guide#part" }, undefined, undefined, context);

			await assert.rejects(execute({ ...ctx, hasUI: false }), /interactive/);
			assert.equal(calls.length, 0);
			await assert.rejects(execute(), /No request was sent/);
			assert.deepEqual(calls.map(([operation]) => operation), ["webfetch.prepare"]);
			assert.match(shown, /https:\/\/example\.org\/guide/);
			assert.doesNotMatch(shown, /#part/);
			approve = true;
			const result = await execute();
			assert.deepEqual(calls.at(-1), ["webfetch.get", { url: "https://example.org/guide" }]);
			assert.match(JSON.stringify(result.content), /External evidence only/);
			assert.equal((result.details as { trust: string }).trust, "untrusted_external");
			previewUrl = "https://example.org/other";
			await assert.rejects(execute(), /did not match/);
			assert.equal(calls.filter(([op]) => op === "webfetch.get").length, 1);
			if (process.env.HARMONY_TEST_WEBFETCH_LIVE === "1") {
				let live: ToolDefinition | undefined;
				registerWebfetch({
					registerTool(definition: ToolDefinition) { live = definition; },
				} as ExtensionAPI, request);
				assert.ok(live);
				const page = await live.execute("public-fixture", { url: "https://www.rfc-editor.org/rfc/rfc8259.html" }, undefined, undefined, ctx);
				assert.match(JSON.stringify(page.content), /JavaScript Object Notation/);
				assert.equal((page.details as { mode: string }).mode, "text");
				console.log("Public HTTPS → Rust → Pi HTML text verified");
			}
			console.log("Base Pi → Harmony Web Fetch: approval and exact normalized URL verified");
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	});
}
