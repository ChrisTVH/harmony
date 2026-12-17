import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { scheduleNested } from "../codemode/continuations/continuation-task.ts";
import { request } from "../transport/request.ts";

import { parsePatchSyntax } from "./schema.ts";
import { patchSyntaxError } from "./syntax-error.ts";

export function registerPatchSyntax(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "harmony_check_patch_syntax",
		label: "Check Patch Syntax",
		description: "Parse Begin Patch / End Patch text without opening project files. This does not check paths, matching context, permissions, or applicability. Nothing is applied. Can be grouped with workspace reads and searches.",
		parameters: Type.Object({ patchText: Type.String() }, { additionalProperties: false }),
		async execute(id, { patchText }, signal, _onUpdate, ctx) {
			try {
				signal?.throwIfAborted();
				if (await scheduleNested({ name: "harmony_check_patch_syntax", args: { patchText } })) return {
					content: [{ type: "text", text: "The read-only syntax check was scheduled." }],
					details: {},
				};
				const result = parsePatchSyntax(await request("patch.check_syntax", ctx.cwd, signal, {
					id,
					params: { patchText },
				}));
				return {
					content: [{
						type: "text",
						text: "Syntax check only. Paths below are unverified input; no files were checked or changed.\n" + JSON.stringify(result),
					}],
					details: result,
				};
			} catch (error) {
				const message = patchSyntaxError(error);
				if (message !== undefined) throw new Error(message, { cause: error });
				throw error;
			}
		},
	});
}
