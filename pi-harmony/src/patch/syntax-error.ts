import { HarmonyError } from "../transport/frame.ts";
import { syntaxErrorLine } from "./schema.ts";

export function patchSyntaxError(error: unknown): string | undefined {
  if (!(error instanceof HarmonyError) || error.code !== "invalid_patch")
    return;
  const line = syntaxErrorLine(error.data);
  return line === undefined ? error.message : `Line ${line}: ${error.message}`;
}
