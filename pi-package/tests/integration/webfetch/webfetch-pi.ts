import { Type } from "typebox";
import { checked, captureTool, type FixtureTool, toolContext } from "../../fixtures/pi.ts";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWebfetch } from "../../../extensions/tools/web/webfetch.ts";
import { request } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, base) => {
		try {
			const calls: Array<[string, unknown]> = [];
			let tool: FixtureTool | undefined;
			let approve = false;
			let previewUrl = "https://example.org/guide";
			let shown = "";
			registerWebfetch({
				...pi,
				registerTool(definition) { tool = captureTool(definition); },
			}, async (operation, _cwd, _signal, options) => {
				calls.push([operation, options?.params]);
				assert.equal(operation, "webfetch.prepare");
				return { url: previewUrl };
			}, async (url) => {
				calls.push(["webfetch.get", { url }]);
				return { url, content_type: "text/plain", text: "Example" };
			});
			const ctx = toolContext(base, { cwd: "/tmp", hasUI: true, ui: { ...base.ui, async select(title: string, options: string[]) {
				shown = title;
				return approve ? options.at(-1) : options[0];
			} } });
			assert.ok(tool);
			const registered = tool;
			const execute = (context = ctx) => registered.execute("fixture", { url: "https://example.org/guide#part" }, undefined, undefined, context);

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
			assert.equal(checked(Type.Object({ trust: Type.String() }), result.details).trust, "untrusted_external");
			previewUrl = "https://example.org/other";
			await assert.rejects(execute(), /did not match/);
			assert.equal(calls.filter(([op]) => op === "webfetch.get").length, 1);
			if (process.env.HARMONY_TEST_WEBFETCH_LIVE === "1") {
				let live: FixtureTool | undefined;
				registerWebfetch({
				...pi,
					registerTool(definition) { live = captureTool(definition); },
				}, request);
				assert.ok(live);
				const page = await live.execute("public-fixture", { url: "https://www.rfc-editor.org/rfc/rfc8259.html" }, undefined, undefined, ctx);
				assert.match(JSON.stringify(page.content), /JavaScript Object Notation/);
				assert.equal(checked(Type.Object({ mode: Type.String() }), page.details).mode, "text");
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
