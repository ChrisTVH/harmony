import { HarmonyError, request } from "../transport/request.ts";
import { parsePatchSyntax, syntaxErrorLine } from "./schema.ts";
import {
  MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
  MAX_SECONDARY_PATCH_BYTES,
} from "./syntax-contract.ts";

export function patchSyntaxInputLimit() {
  return {
    status: "limit_exceeded",
    max_patch_bytes: MAX_SECONDARY_PATCH_BYTES,
    max_argument_bytes: MAX_SECONDARY_PATCH_ARGUMENT_BYTES,
  };
}

/** Parse bounded model-supplied text only. Authorization belongs to the caller. */
export async function boundedPatchSyntax(
  cwd: string,
  patchText: string,
  signal: AbortSignal,
  send = request,
): Promise<object> {
  signal.throwIfAborted();
  if (
    Buffer.byteLength(patchText) > MAX_SECONDARY_PATCH_BYTES ||
    Buffer.byteLength(JSON.stringify({ patchText })) >
      MAX_SECONDARY_PATCH_ARGUMENT_BYTES
  )
    return patchSyntaxInputLimit();
  try {
    const frame = await send("patch.check_syntax", cwd, signal, {
      params: { patchText },
    });
    signal.throwIfAborted();
    return { status: "valid", ...parsePatchSyntax(frame) };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof HarmonyError)) throw error;
    if (error.code === "invalid_patch")
      return {
        status: "invalid_patch",
        line: syntaxErrorLine(error.data) ?? null,
      };
    if (error.code === "limit_exceeded")
      return { status: "limit_exceeded", reason: "parser_limit" };
    throw error;
  }
}
