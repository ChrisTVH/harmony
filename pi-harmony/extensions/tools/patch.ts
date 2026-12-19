import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ScratchQuery } from "../../src/scratch/runtime.ts";
import { registerApplyPatch } from "../../src/patch/apply.ts";
import { registerPatchSyntax } from "../../src/patch/syntax.ts";

export default function (pi: ExtensionAPI, scratch?: ScratchQuery): void {
  registerPatchSyntax(pi);
  registerApplyPatch(pi, undefined, scratch);
}
