import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerPlan } from "../../../extensions/plan.ts";
import { ENTRY, type Plan, type Step } from "../../../src/plan/state.ts";

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		const fixture = mkdtempSync(join(tmpdir(), "harmony-plan-"));
		try {
			let manager = SessionManager.create(fixture, fixture);
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "Plan fixture" }], timestamp: Date.now() });
			const before = manager.getLeafId()!;
			type Handler = (event: unknown, ctx: ExtensionContext) => void;
			const handlers = new Map<string, Handler>();
			let widget: string[] | undefined;
			let tool!: ToolDefinition;
			registerPlan({
				on(event: string, handler: Handler) { handlers.set(event, handler); },
				registerCommand() {},
				registerTool(definition: ToolDefinition) { tool = definition; },
				appendEntry(type: string, data: unknown) { manager.appendCustomEntry(type, data); },
			} as unknown as ExtensionAPI);
			const ctx = {
				hasUI: true, get sessionManager() { return manager; },
				ui: { setWidget(_key: string, lines: string[] | undefined) { widget = lines; } },
			} as unknown as ExtensionContext;
			const execute = async (params: unknown) => (await tool.execute("fixture", params, undefined, undefined, ctx)).details as Plan & {status: string};
			const replace = (revision: string | null, steps: Step[]) => execute({ action: "replace", revision, steps });
			const refresh = (event: string) => handlers.get(event)?.({}, ctx);
			const steps: Step[] = [
				{id:"design", text:"Trace the layout", status:"in_progress"},
				{id:"check", text:"Verify the layout", status:"pending"},
			];

			refresh("session_start");
			assert.equal(widget, undefined);
			const common = await replace(null, steps);
			assert.ok(common.revision && common.status === "updated");
			assert.match(widget?.[0] ?? "", /0\/2/);
			const same = await replace(common.revision, steps);
			assert.equal(same.status, "unchanged");
			assert.equal(same.revision, common.revision);
			await assert.rejects(replace(common.revision, [steps[0], steps[0]]), /unique/);
			await assert.rejects(replace(common.revision, [{...steps[0], text: "line\nbreak"}]), /one visible line/);
			const a = await replace(common.revision, [{...steps[0], status:"completed"}, steps[1]]);
			assert.match(widget?.[0] ?? "", /1\/2/);
			assert.equal((await replace(common.revision, [])).status, "stale");

			manager.branch(common.revision);
			refresh("session_tree");
			assert.match(widget?.[0] ?? "", /0\/2/);
			const b = await replace(common.revision, [{...steps[0], status:"blocked"}, steps[1]]);
			assert.notEqual(a.revision, b.revision);
			assert.match(widget?.join("\n") ?? "", /! \[design\]/);
			const sessionFile = manager.getSessionFile();
			assert.ok(sessionFile);

			manager = SessionManager.open(sessionFile, fixture);
			refresh("session_start");
			assert.deepEqual((await execute({action:"list"})).steps, b.steps);
			assert.match(widget?.join("\n") ?? "", /! \[design\]/);
			manager.branch(a.revision!);
			refresh("session_tree");
			assert.deepEqual((await execute({action:"list"})).steps, a.steps);
			const cleared = await replace(a.revision, []);
			assert.equal(cleared.status, "updated");
			assert.equal(widget, undefined);
			manager.branch(before);
			refresh("session_tree");
			assert.equal((await execute({action:"list"})).revision, null);
			assert.equal(widget, undefined);
			assert.equal(manager.getEntries().filter(e => e.type === "custom" && e.customType === ENTRY).length, 4);
			console.log("Base Pi SessionManager → Harmony Plan: branch, revision, clear and disk resume verified");
		} catch (error) {
			console.error(error);
			process.exitCode = 1;
		} finally {
			rmSync(fixture, { recursive: true, force: true });
			process.exit(process.exitCode ?? 0);
		}
	});
}
