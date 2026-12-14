import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerQuestion } from "../../../extensions/question.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		try {
			let tool: ToolDefinition | undefined;
			registerQuestion({ registerTool(definition: ToolDefinition) { tool = definition; } } as ExtensionAPI);
			assert.ok(tool);
			let selected: string | undefined = "Blue";
			let typed: string | undefined = "Use violet";
			let prompts = 0;
			const ctx = {
				hasUI: true,
				ui: {
					async select(title: string, options: string[], opts: { blockedKind: string }) {
						prompts++;
						assert.equal(title, "Which colour?");
						assert.deepEqual(options, ["Cancel question", "Blue", "Red", "Type a different answer"]);
						assert.equal(opts.blockedKind, "question");
						return selected;
					},
					async input(_title: string, _hint: string, opts: { blockedKind: string }) {
						prompts++;
						assert.equal(opts.blockedKind, "question");
						return typed;
					},
				},
			} as unknown as ExtensionContext;
			const proposed = { question: "Which colour?", options: ["Blue", "Red"] };
			const execute = (params = proposed, context = ctx, signal?: AbortSignal) => tool!.execute("fixture", params, signal, undefined, context);
			assert.deepEqual((await execute()).details, { status: "answered", source: "option", answer: "Blue" });
			selected = "Type a different answer";
			assert.deepEqual((await execute()).details, { status: "answered", source: "text", answer: "Use violet" });
			selected = undefined;
			assert.deepEqual((await execute()).details, { status: "cancelled" });
			typed = undefined;
			assert.deepEqual((await tool.execute("free", { question: proposed.question }, undefined, undefined, ctx)).details, { status: "cancelled" });
			const count = prompts;
			assert.deepEqual((await execute(proposed, ctx, AbortSignal.abort())).details, { status: "cancelled" });
			await assert.rejects(execute(proposed, { ...ctx, hasUI: false }), /interactive/);
			await assert.rejects(execute({ ...proposed, options: ["Blue", "blue"] }), /distinct/);
			assert.equal(prompts, count);
			console.log("Base Pi → Harmony Question: selection, free-form answer, cancellation and headless refusal verified");
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	});
}
