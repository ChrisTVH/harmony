import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isAbsolute } from "node:path";
import { HarmonyError, request } from "../client.ts";

type Change = { kind: "added" | "updated" | "deleted"; path: string }
	| { kind: "moved"; from: string; path: string };

function isChange(value: unknown): value is Change {
	if (!value || typeof value !== "object" || !("path" in value) || typeof value.path !== "string" || !("kind" in value)) return false;
	if (value.kind === "moved") return "from" in value && typeof value.from === "string";
	return value.kind === "added" || value.kind === "updated" || value.kind === "deleted";
}

function summarize(change: Change): string {
	return change.kind === "moved"
		? `moved ${JSON.stringify(change.from)} → ${JSON.stringify(change.path)}`
		: `${change.kind} ${JSON.stringify(change.path)}`;
}

export function registerApplyPatch(pi: ExtensionAPI) {
	const root = process.env.HARMONY_APPLY_PATCH_ROOT ?? "";
	if (process.platform !== "linux" || process.env.HARMONY_APPLY_PATCH_TRUSTED !== "1" || !isAbsolute(root) ||
		!root.split("/").some((part) => part && part !== "." && part !== "..") || root.split("/").includes("..")) return;
	pi.registerTool({
		name: "harmony_apply_patch",
		label: "Harmony Apply Patch",
		description: "Apply an exact text patch in the operator-approved workspace. Use *** Begin Patch, Add/Delete/Update File headers and *** End Patch. Supply unique context for updates. Check workspace state before retrying a partial or unknown result.",
		parameters: Type.Object({ patchText: Type.String({ description: "Full Harmony patch; paths must be relative to the authorized workspace." }) }, { additionalProperties: false }),
		async execute(id, { patchText }, signal, _onUpdate, ctx) {
			let result: unknown;
			try {
				result = await request("apply_patch", ctx.cwd, signal, { id, lifecycle: "mutation", params: { patchText } });
			} catch (error) {
				if (error instanceof HarmonyError && error.code === "partial_apply" && error.data) {
					throw new Error(`${error.message}\n${JSON.stringify(error.data)}`);
				}
				throw error;
			}
			if (!result || typeof result !== "object" || !("changes" in result) || !Array.isArray(result.changes) ||
				!result.changes.every(isChange)) {
				throw new Error("Invalid Harmony patch summary. Verify the workspace before retrying.");
			}
			return { content: [{ type: "text", text: result.changes.map(summarize).join("\n") }], details: result };
		},
	});
}
