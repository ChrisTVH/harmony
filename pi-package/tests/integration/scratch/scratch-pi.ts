import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import registerScratch from "../../../extensions/tools/scratch.ts";
import { SCRATCH_TOOL } from "../../../src/scratch/errors.ts";
import { captureTool, fixtureModel, registeredTool, toolContext, type FixtureTool } from "../../fixtures/pi.ts";

export default function(pi: ExtensionAPI): void {
	const hooks = new Map<string, unknown>();
	const tools = new Map<string, FixtureTool>();
	registerScratch({
		...pi,
		on(event, handler) {
			hooks.set(event, handler);
			return () => { hooks.delete(event); };
		},
		registerTool(tool) {
			tools.set(tool.name, captureTool(tool));
			pi.registerTool(tool);
		},
	}, join(process.env.HOME!, "scratch"));
	pi.on("session_start", async (_event, base) => {
		try {
			const ctx = toolContext(base, { model: fixtureModel("scratch-test", ["text"]) });
			const anotherModel = { ...ctx, model: fixtureModel("other", ["text"]) };
			const path = "/tmp/harmony/tests/result.txt";
			const data = "synthetic-scratch-document";
			const execute = registeredTool(tools, SCRATCH_TOOL).execute;
			const invoke = (id: string, params: unknown, context = ctx) => execute(id, params, undefined, undefined, context);
			const event = (kind: string, input: object, context = ctx) => {
				const hook = hooks.get(kind);
				assert.equal(typeof hook, "function");
				return Reflect.apply(hook as Function, undefined, [input, context]);
			};
			await assert.rejects(invoke("outside", { action: "write", path: "/tmp/shared.txt", text: data }), /exact file path/);
			await invoke("write", { action: "write", path, text: data });
			const read = await invoke("read", { action: "read", path });
			assert.doesNotMatch(JSON.stringify(read), /synthetic-scratch-document/);
			const receive = (id: string, result: object, context = ctx) => event("context", {
				type: "context", messages: [{ role: "toolResult", toolName: SCRATCH_TOOL, toolCallId: id, ...result }],
			}, context);
			assert.match(JSON.stringify(await receive("read", read)), /synthetic-scratch-document/);
			assert.doesNotMatch(JSON.stringify(await receive("read", read)), /synthetic-scratch-document/);
			const wrong = await invoke("wrong", { action: "read", path });
			assert.doesNotMatch(JSON.stringify(await receive("wrong", wrong, anotherModel)), /synthetic-scratch-document/);
			await invoke("remove", { action: "remove", path });
			await assert.rejects(invoke("missing", { action: "read", path }), /not found/);
			await invoke("write-again", { action: "write", path, text: data });
			await event("session_tree", { type: "session_tree", newLeafId: null, oldLeafId: null });
			await assert.rejects(invoke("after-tree", { action: "read", path }), /not found/);
			await invoke("write-before-reload", { action: "write", path, text: data });
			await event("session_shutdown", { type: "session_shutdown", reason: "reload" });
			await event("session_start", { type: "session_start", reason: "reload" });
			await assert.rejects(invoke("after-reload", { action: "read", path }), /not found/);
			console.log("Pi virtual scratch is bounded, private and cleared on branch changes");
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	});
}
