import { SCRATCH_ROOT, isScratchAttachmentPath } from "./store.ts";
export { isScratchAttachmentPath };
import type { Transcript } from "../interaction/delivery.ts";

export const SCRATCH_MARKER = "harmonyScratch";
export const SCRATCH_RECEIPT = "[Harmony: scratch tool output not retained.]";
const readers = new Set([
  "harmony_read",
  "harmony_view",
  "harmony_ls",
  "harmony_find",
  "harmony_grep",
]);

export function isScratchPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    (path === SCRATCH_ROOT || path.startsWith(SCRATCH_ROOT + "/"))
  );
}

export function isScratchReadCall(tool: string, args: unknown): boolean {
  return (
    readers.has(tool) &&
    !!args &&
    typeof args === "object" &&
    "path" in args &&
    isScratchPath(args.path)
  );
}

export function isScratchPatchCall(tool: string, args: unknown): boolean {
  return (
    (tool === "harmony_preview_patch" || tool === "harmony_apply_patch") &&
    !!args &&
    typeof args === "object" &&
    "scope" in args &&
    args.scope === "scratch"
  );
}

export function isScratchReceipt(message: Transcript): boolean {
  return (
    (readers.has(message.toolName ?? "") ||
      message.toolName === "harmony_preview_patch" ||
      message.toolName === "harmony_apply_patch") &&
    !!message.details &&
    typeof message.details === "object" &&
    Object.hasOwn(message.details, SCRATCH_MARKER) &&
    Array.isArray(message.content) &&
    message.content.length === 1 &&
    message.content[0]?.type === "text" &&
    message.content[0]?.text === SCRATCH_RECEIPT
  );
}
