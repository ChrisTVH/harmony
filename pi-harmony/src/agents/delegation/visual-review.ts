import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { quotedField } from "../../interaction/quote.ts";
import {
  canReviewSecondaryImage,
  reviewSecondaryImage,
} from "../../tui/screens/secondary-image-review.ts";
import { exactSecondaryPngPath } from "./artifact.ts";

const PREVIEW_LIMIT = 32 * 1024;
const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const sha256 = Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" });
const Frame = Type.Object(
  {
    kind: Type.Literal("delegated_image_preview"),
    path: Type.String({ maxLength: 512 }),
    mime: Type.Literal("image/png"),
    revision: Type.String({
      maxLength: 128,
      pattern: "^[a-f0-9]+(?::[a-f0-9]+){6}(?![\\s\\S])",
    }),
    source_sha256: sha256,
    preview_sha256: sha256,
    data: Type.String({
      minLength: 1,
      maxLength: Math.ceil(PREVIEW_LIMIT / 3) * 4,
    }),
  },
  { additionalProperties: false },
);
type ReviewContext = Pick<ExtensionContext, "hasUI" | "mode" | "ui">;

function checked(value: unknown, path: string) {
  if (!Value.Check(Frame, value) || value.path !== path)
    throw new Error("The image preview did not match the assignment.");
  const bytes = Buffer.from(value.data, "base64");
  if (
    bytes.length < 24 ||
    bytes.length > PREVIEW_LIMIT ||
    !bytes.subarray(0, 16).equals(pngHeader) ||
    bytes.toString("base64") !== value.data ||
    createHash("sha256").update(bytes).digest("hex") !== value.preview_sha256
  ) {
    throw new Error("Invalid secondary PNG preview.");
  }
  for (const offset of [16, 20]) {
    const axis = bytes.readUInt32BE(offset);
    if (!axis || axis > 960)
      throw new Error("Invalid secondary PNG preview dimensions.");
  }
  return Object.freeze({ ...value });
}

type Preview = Readonly<Static<typeof Frame>>;
type Recipient = Readonly<{ label: string; verify(signal: AbortSignal): void }>;
export interface ReviewedPng {
  take(signal: AbortSignal): Promise<Preview>;
  discard(): void;
}

function matchesPreview(fresh: Preview, approved: Preview): boolean {
  return (
    fresh.revision === approved.revision &&
    fresh.source_sha256 === approved.source_sha256 &&
    fresh.preview_sha256 === approved.preview_sha256 &&
    fresh.data === approved.data
  );
}

/** Host-only approval. No attachment, network dispatch or bytes on the public permit. */
export async function reviewDelegatedPng(
  ctx: ReviewContext,
  path: string,
  assignedPath: string,
  recipient: Recipient,
  signal: AbortSignal,
  current: (active: AbortSignal) => Promise<void>,
  load: (active: AbortSignal) => Promise<unknown>,
): Promise<Readonly<ReviewedPng> | undefined> {
  if (
    !canReviewSecondaryImage(ctx) ||
    path !== assignedPath ||
    !exactSecondaryPngPath(path)
  )
    return;
  const check = async (active: AbortSignal) => {
    active.throwIfAborted();
    recipient.verify(active);
    await current(active);
    active.throwIfAborted();
    recipient.verify(active);
  };
  const recheck = async (approved: Preview, active: AbortSignal) => {
    await check(active);
    const fresh = checked(await load(active), path);
    await check(active);
    if (!matchesPreview(fresh, approved))
      throw new Error("The approved PNG changed; review a new preview.");
  };
  await check(signal);
  const preview = checked(await load(signal), path);
  await check(signal);
  const accepted = await reviewSecondaryImage(
    ctx,
    preview.data,
    [
      "Recipient: " + quotedField(recipient.label),
      "Project file: " + quotedField(path),
    ],
    signal,
  );
  if (!accepted) return;
  await recheck(preview, signal);
  let pending: Preview | undefined = preview;
  const revoked = new AbortController();
  const discard = () => {
    revoked.abort();
    pending = undefined;
    signal.removeEventListener("abort", discard);
  };
  signal.addEventListener("abort", discard, { once: true });
  return Object.freeze({
    discard,
    async take(useSignal: AbortSignal): Promise<Preview> {
      const approved = pending;
      pending = undefined;
      if (!approved || revoked.signal.aborted)
        throw new Error("The PNG approval is no longer available.");
      try {
        const active = AbortSignal.any([signal, useSignal, revoked.signal]);
        await recheck(approved, active);
        active.throwIfAborted();
        return approved;
      } finally {
        discard();
      }
    },
  });
}
