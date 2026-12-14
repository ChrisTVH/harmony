// Run in a disposable Pi workspace with a matching Harmony binary.
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { projectReadDelivery, WITHHELD } from "../../../src/read/delivery.ts";
import installRead from "../../../extensions/read.ts";
import { registerQuestion } from "../../../extensions/question.ts";

export default function (pi: ExtensionAPI): void {
	const tools = new Map<string, ToolDefinition>();
	const register = { on: pi.on.bind(pi), registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); } } as ExtensionAPI;
	installRead(register);
	registerQuestion(register);
	pi.on("session_start", async (_event, ctx) => {
		const file = join(ctx.cwd, "read-approval-fixture.txt");
		let made = false;
		let status = 1;
		try {
			writeFileSync(file, "apricot fixture\n", { flag: "wx" });
			made = true;
			process.env.HARMONY_PERMISSION_RULES = JSON.stringify({rules: [
				{ action: "read", resource: "read-approval-fixture.txt", effect: "ask" },
				{ action: "question", resource: "operator", effect: "ask" },
			]});
			let mode: "reject" | "approve" | "change" = "reject";
			let dialogs = 0;
			let confirms = 0;
			const operator = {
				...ctx,
				hasUI: true,
				model: { id: "approved-text", provider: "fixture", api: "openai-completions", baseUrl: "http://127.0.0.1:1", input: ["text"] },
				ui: {
					...ctx.ui,
					async confirm() { confirms++; return "invalid confirmation"; },
					async select(title: string, options: string[], opts: { timeout?: number; blockedKind: string }) {
						dialogs++;
						assert.equal(opts.timeout, undefined);
						assert.equal(opts.blockedKind, "permission");
						assert.doesNotMatch(title, /apricot fixture|changed after review/);
						if (mode === "reject") return "Cancel";
						if (options.includes("Next page")) return "Next page";
						assert.ok(options.includes("Read this file once"));
						if (mode === "change") writeFileSync(file, "changed after review\n");
						return "Read this file once";
					},
				},
			} as unknown as ExtensionContext;
			const read = (context = operator) => tools.get("harmony_read")!.execute("file", { path:"read-approval-fixture.txt", limit:1 }, undefined, undefined, context);
			await assert.rejects(read({ ...operator, hasUI: false }), /permission_required/);
			assert.equal(dialogs, 0);
			await assert.rejects(read(), /read declined/);
			mode = "approve";
			const approved = await read();
			assert.deepEqual(approved.content, [{type:"text", text:WITHHELD}]);
			const messages = [{role:"toolResult", toolName:"harmony_read", toolCallId:"file", ...approved}];
			assert.match(JSON.stringify(projectReadDelivery(messages, operator)), /apricot fixture/);
			assert.equal(projectReadDelivery(messages, operator), undefined);
			mode = "change";
			await assert.rejects(read(), /stale_read_review/);

			const before = dialogs;
			const result = await tools.get("harmony_ask_question")!.execute("question", {question:"Which colour?", options:["Red","Blue"]}, undefined, undefined, operator);
			assert.deepEqual(result.details, {status:"cancelled"});
			assert.equal(confirms, 1);
			assert.equal(dialogs, before, "malformed consent must not open a questionnaire");
			console.log("Base Pi → Harmony: exact read approval, cancel, changed file, no UI, and strict Questions consent verified");
			status = 0;
		} catch (error) {
			console.error(error);
		} finally {
			if (made) unlinkSync(file);
		}
		process.exit(status);
	});
}
