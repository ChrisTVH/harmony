import { extname } from "node:path";
import type { Content } from "../interaction/delivery.ts";

export type AttachmentMime =
  "text/plain" | "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export interface TemporaryAttachment {
  name: string;
  mimeType: AttachmentMime;
  bytes: Uint8Array;
}
const imageExtensions = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
} as const;

/** Snapshot the exact bounded provider-ready content, not the original path.
 * A converted PDF page, image or spreadsheet is kept in its prepared format. */
export function temporaryAttachment(
  name: string,
  content: readonly Content[],
): TemporaryAttachment {
  const image = content.find((part) => part.type === "image");
  const clean =
    name.replace(/[^a-z0-9_.-]+/giu, "-").replace(/^[.-]+/u, "") ||
    "attachment";
  if (image?.type === "image") {
    if (!Object.hasOwn(imageExtensions, image.mimeType))
      throw new Error("Unsupported temporary image format.");
    const mimeType = image.mimeType as keyof typeof imageExtensions;
    const ext = imageExtensions[mimeType];
    const leaf =
      clean.slice(0, clean.length - extname(clean).length).slice(0, 54) ||
      "image";
    const bytes = Buffer.from(image.data, "base64");
    if (!bytes.length || bytes.toString("base64") !== image.data)
      throw new Error("Invalid temporary image data.");
    return { name: leaf + ext, mimeType, bytes };
  }
  const raw = content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  // The file holds the prepared excerpt/listing; the surrounding conversation
  // already carries the display label and purpose.
  const body =
    raw.startsWith("Attached ") && raw.includes("\n")
      ? raw.slice(raw.indexOf("\n") + 1)
      : raw;
  const safeExt =
    /\.(txt|md|csv|json|yaml|yml|ts|js|rs|py|html|css|xml|log|toml)$/iu.test(
      clean,
    );
  const leaf =
    safeExt && clean.length <= 63 ? clean : clean.slice(0, 52) + ".txt";
  return {
    name: leaf,
    mimeType: "text/plain",
    bytes: Buffer.from(body, "utf8"),
  };
}
