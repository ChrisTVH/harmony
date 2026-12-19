import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Content } from "../interaction/delivery.ts";
import type { AttachmentSelection } from "../tui/editor/attachments.ts";

export interface DraftAttachment {
  selection: AttachmentSelection;
  clipboard?: { bytes: Uint8Array; mimeType: string };
}

export const MAX_DRAFT_ATTACHMENTS = 8;
export const MAX_ATTACHMENT_PAYLOAD = 5 * 1024 * 1024;
export const MAX_CLIPBOARD_BYTES = 20 * 1024 * 1024;

export function draftKey(): string {
  return randomUUID().replaceAll("-", "").slice(0, 16);
}

export function attachmentName(selection: AttachmentSelection): string {
  return basename(selection.path) || "attachment";
}

export function inlineAttachmentSize(content: readonly Content[]): number {
  return content.reduce(
    (sum, item) =>
      sum +
      (item.type === "text" ? Buffer.byteLength(item.text) : item.data.length),
    0,
  );
}

export interface BoundDraft {
  text: string;
  titleProse: string;
  attachments: DraftAttachment[];
}

export function bindDraft(
  text: string,
  draft: ReadonlyMap<string, DraftAttachment>,
): BoundDraft | undefined {
  // Syntax alone grants nothing. Only an exact marker previously inserted
  // into this live editor can resolve to an operator-selected attachment.
  const attachments: DraftAttachment[] = [];
  const seen = new Set<DraftAttachment>();
  let changed = false;
  const chips = /⟦[^⟦⟧\r\n]{1,200}⟧/gu;
  const replaced = text.replace(chips, (marker) => {
    const item = draft.get(marker);
    if (!item) return marker;
    changed = true;
    const selected = item.selection;
    if (selected.mode === "reference")
      return (
        "Reference: " +
        JSON.stringify(selected.path) +
        (selected.range
          ? " (lines " +
            selected.range.start +
            "–" +
            (selected.range.end ?? selected.range.start) +
            ")"
          : selected.page !== undefined
            ? " (page " + selected.page + ")"
            : "")
      );
    if (!seen.has(item)) {
      attachments.push(item);
      seen.add(item);
    }
    return (
      "[Harmony attachment: " + JSON.stringify(attachmentName(selected)) + "]"
    );
  });
  if (!changed) return;
  const titleProse = text
    .replace(chips, (marker) => (draft.has(marker) ? " " : marker))
    .trim();
  return { text: replaced, titleProse, attachments };
}

export function userPromptText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === "text" &&
    typeof content[0].text === "string"
  ) {
    return content[0].text;
  }
}
