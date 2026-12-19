import { Type } from "typebox";

export const MAX_SECONDARY_PATCH_BYTES = 4096;
export const MAX_SECONDARY_PATCH_ARGUMENT_BYTES = 8192;

export const PATCH_SYNTAX_TOOL = "harmony_check_patch_syntax";
export const PATCH_SYNTAX_DESCRIPTION =
  "Parse Begin Patch / End Patch text without opening project files. This does not check paths, matching context, permissions, or applicability. Nothing is applied.";
export const PatchSyntaxParameters = Type.Object(
  { patchText: Type.String() },
  { additionalProperties: false },
);
