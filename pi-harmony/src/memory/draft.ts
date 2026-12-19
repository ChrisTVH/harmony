import { notifyOperator } from "../tui/host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  boundedDraftPaste as pasteWithinLimit,
  readDraft,
} from "../tui/screens/memory-draft.ts";
import { interact } from "../interaction/lifecycle.ts";
import {
  extractMemoryDraft,
  MAX_MEMORY_DRAFT_BYTES,
  reviewCapture,
} from "./capture.ts";
import type { MemoryClient } from "./client.ts";

const submitted = new WeakSet<object>();

export function boundedDraftPaste(
  text: string,
  existingBytes: number,
): string | undefined {
  return pasteWithinLimit(text, existingBytes, MAX_MEMORY_DRAFT_BYTES);
}

export async function reviewLocalMemoryDraft(
  ctx: ExtensionContext,
  client: MemoryClient,
  scopeIsCurrent: () => boolean,
): Promise<void> {
  const manager = ctx.sessionManager;
  const session = manager.getSessionId();
  const leaf = manager.getLeafId();
  const cwd = ctx.cwd;
  const current = () =>
    scopeIsCurrent() &&
    !ctx.signal?.aborted &&
    ctx.sessionManager === manager &&
    ctx.cwd === cwd &&
    manager.getSessionId() === session &&
    manager.getLeafId() === leaf;
  if (!current()) return;
  if (submitted.has(manager)) {
    notifyOperator(
      ctx.ui,
      "A Memory draft is already being reviewed in this session.",
      "info",
    );
    return;
  }
  submitted.add(manager);
  try {
    const draft = await interact(ctx, ctx.signal, async (signal) => {
      const text = await readDraft(ctx, signal, MAX_MEMORY_DRAFT_BYTES);
      if (typeof text !== "string" || !current()) return;
      if (Buffer.byteLength(text) > MAX_MEMORY_DRAFT_BYTES) {
        notifyOperator(
          ctx.ui,
          "Memory draft exceeds 16 KiB; nothing was saved.",
          "warning",
        );
        return;
      }
      // The editor's raw text never reaches the review, provider, or broker.
      return extractMemoryDraft(text);
    });
    if (draft && current())
      await reviewCapture(ctx, client, draft, current, "draft");
  } finally {
    submitted.delete(manager);
  }
}
