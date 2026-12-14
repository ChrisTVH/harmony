import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { HarmonyError, request } from "../transport/request.ts";

import { parsePatchSyntax, syntaxErrorLine } from "./schema.ts";

export function registerPatchSyntax(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "harmony_check_patch_syntax",
		label: "Check Patch Syntax",
		description: "Parse Begin Patch / End Patch text without opening project files. This does not check paths, matching context, permissions, or applicability. Nothing is applied.",
		parameters: Type.Object({ patchText: Type.String() }, { additionalProperties: false }),
		async execute(id, { patchText }, signal, _onUpdate, ctx) {
			try {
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
				if (error instanceof HarmonyError && error.code === "invalid_patch") {
					const line = syntaxErrorLine(error.data);
					if (line !== undefined) {
						throw new Error(`Line ${line}: ${error.message}`, { cause: error });
					}
				}
				throw error;
			}
		},
	});
}
