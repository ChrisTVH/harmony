import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerApplyPatch } from "../../src/patch/apply.ts";
import { registerPatchSyntax } from "../../src/patch/syntax.ts";

export default function (pi: ExtensionAPI): void {
	registerPatchSyntax(pi);
	registerApplyPatch(pi);
}
