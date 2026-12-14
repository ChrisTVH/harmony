// Explicitly load in an isolated base Pi session; no model or external provider.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import patch from "../../../extensions/patch.ts";
import status from "../../../extensions/status.ts";
import websearch from "../../../extensions/websearch.ts";
import { HarmonyError, request } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
	const tools = new Map<string, ToolDefinition>();
	const register = { registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); pi.registerTool(tool); } } as ExtensionAPI;
	status(register);
	websearch(register);
	pi.on("session_start", async (_event, ctx) => {
		const workspace = await mkdtemp(join(tmpdir(), "harmony-pi-patch-"));
		const oldRoot = process.env.HARMONY_APPLY_PATCH_ROOT;
		const oldTrusted = process.env.HARMONY_APPLY_PATCH_TRUSTED;
		let exit = 1;
		try {
			process.env.HARMONY_APPLY_PATCH_ROOT = workspace;
			process.env.HARMONY_APPLY_PATCH_TRUSTED = "1";
			patch(register);
			assert.equal(tools.has("harmony_check_patch_syntax"), true);
			assert.equal(tools.has("harmony_apply_patch"), true);
			let answer = "Cancel";
			const pages: string[] = [];
			const interactive = {
				...ctx, hasUI: true,
				ui: { ...ctx.ui, async select(title: string, options: string[]) {
					pages.push(title);
					if (answer === "Cancel") return answer;
					return options.includes("Next page") ? "Next page" : answer;
				} },
			};
			const run = (patchText: string) => tools.get("harmony_apply_patch")!.execute("patch", { patchText }, undefined, undefined, interactive);
			const config = await request("capabilities", ctx.cwd) as { operations: Array<{operation: string; permissions: string[]}> };
			assert.deepEqual(config.operations.find((item) => item.operation === "apply_patch")?.permissions, ["write"]);
			const plan = "*** Begin Patch\n*** Update File: note.txt\n@@\n-old\n+new\n*** End Patch";
			await writeFile(join(workspace, "note.txt"), "old\r\n");
			delete process.env.HARMONY_APPLY_PATCH_TRUSTED;
			await assert.rejects(run(plan), (error) => error instanceof HarmonyError && error.code === "permission_denied");
			assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "old\r\n");
			process.env.HARMONY_APPLY_PATCH_TRUSTED = "1";
			const preview = await tools.get("harmony_preview_patch")!.execute("review", { patchText: plan }, undefined, undefined, ctx);
			assert.match((preview.content[0] as {text:string}).text, /-old/);
			await assert.rejects(run(plan), /not approved/);
			assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "old\r\n");
			answer = "Apply exactly this plan";
			const applied = (await run(plan)).details as { changes: unknown[]; diffs: Array<{diff:string}> };
			assert.deepEqual(applied.changes, [{ kind: "updated", path: "note.txt" }]);
			assert.equal(applied.diffs.length, 1);
			assert.match(pages.join("\n"), /\+new/);
			assert.deepEqual(await readdir(workspace), ["note.txt"]);
			assert.equal(await readFile(join(workspace, "note.txt"), "utf8"), "new\r\n");
			const nested = "*** Begin Patch\n*** Add File: docs/examples/intro.txt\n+hello\n*** End Patch";
			const nestedPreview = await tools.get("harmony_preview_patch")!.execute("review", { patchText: nested }, undefined, undefined, ctx);
			assert.match((nestedPreview.content[0] as { text: string }).text, /create directory "docs\/examples"/);
			assert.deepEqual(await readdir(workspace), ["note.txt"]);
			answer = "Cancel";
			await assert.rejects(run(nested), /not approved/);
			assert.deepEqual(await readdir(workspace), ["note.txt"]);
			answer = "Apply exactly this plan";
			pages.length = 0;
			const nestedResult = (await run(nested)).details as { changes: unknown[] };
			assert.deepEqual(nestedResult.changes, [
				{ kind: "created_directory", path: "docs" },
				{ kind: "created_directory", path: "docs/examples" },
				{ kind: "added", path: "docs/examples/intro.txt" },
			]);
			assert.match(pages.join("\n"), /create directory "docs\/examples"/);
			assert.equal(await readFile(join(workspace, "docs/examples/intro.txt"), "utf8"), "hello\n");
			const ready = await tools.get("harmony_status")!.execute("status", {}, undefined, undefined, ctx);
			assert.equal((ready.details as { ready: boolean }).ready, true);
			await assert.rejects(tools.get("harmony_websearch")!.execute("search", { query: "fixture" }, undefined, undefined, ctx),
				(error) => error instanceof HarmonyError && error.code === "search_disabled");
			console.log("Base Pi → Harmony apply_patch: discovery, denied, authorized change, status and search compatibility OK");
			exit = 0;
		} catch (error) {
			console.error(error);
		} finally {
			if (oldTrusted === undefined) delete process.env.HARMONY_APPLY_PATCH_TRUSTED;
			else process.env.HARMONY_APPLY_PATCH_TRUSTED = oldTrusted;
			if (oldRoot === undefined) delete process.env.HARMONY_APPLY_PATCH_ROOT;
			else process.env.HARMONY_APPLY_PATCH_ROOT = oldRoot;
			await rm(workspace, { recursive: true, force: true });
		}
		process.exit(exit);
	});
}
