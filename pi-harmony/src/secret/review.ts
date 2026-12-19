import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FormField } from "../tui/components/form-frame.ts";
import {
  showReviewOverlay,
  type OverlayChoice,
} from "../tui/components/review-overlay.ts";

export type SecretApproval = OverlayChoice;
export function reviewSecretApproval(
  ctx: Pick<ExtensionContext, "ui">,
  title: string,
  message: string | readonly FormField[],
  signal: AbortSignal,
  allowSession: boolean,
): Promise<SecretApproval> {
  return showReviewOverlay(ctx, title, message, signal, allowSession, "Secret");
}

/** Read every page before a separate, non-default final approval. */
export async function reviewSecret(
  ctx: Pick<ExtensionContext, "ui">,
  title: string,
  message: string | readonly FormField[],
  signal: AbortSignal,
): Promise<boolean> {
  return (
    (await reviewSecretApproval(ctx, title, message, signal, false)) === "once"
  );
}
