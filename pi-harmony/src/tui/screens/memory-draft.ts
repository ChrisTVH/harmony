import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readMultiline } from "../components/multiline-input.ts";

/** Bound a paste before passing any of it to the Pi editor. */
export function boundedDraftPaste(
  text: string,
  existingBytes: number,
  limit: number,
): string | undefined {
  const available = limit - existingBytes;
  if (Buffer.byteLength(text) > available) return undefined;
  const normalized = text.replace(/\r\n?/gu, "\n").replace(/\t/gu, "    ");
  if (
    Buffer.byteLength(normalized) > available ||
    /(?![\t\n])\p{Cc}/u.test(normalized)
  )
    return undefined;
  return normalized;
}

export function readDraft(
  ctx: Pick<ExtensionContext, "ui">,
  signal: AbortSignal,
  limit: number,
): Promise<string | undefined> {
  return readMultiline(ctx, signal, {
    title: "Memory draft (local; no model)",
    help: "Paste your own statements. Enter reviews · Shift+Enter adds a line · Esc cancels",
    rejected:
      "Paste rejected: limit " + limit / 1024 + " KiB; plain text only.",
    fallback: "Paste your own stated preferences",
    acceptPaste: (text, used) => boundedDraftPaste(text, used, limit),
  });
}
