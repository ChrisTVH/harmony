import { homedir } from "node:os";
import { basename, extname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseListing, parseSearch } from "../discovery/schema.ts";
import { relativeWorkspacePath } from "../permissions/workspace-path.ts";
import { HarmonyError, request } from "../transport/request.ts";
import type { AttachmentCandidate } from "../tui/editor/attachments.ts";

const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}⟦⟧]/u;
const image = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const binary = new Set([
  ".zip",
  ".7z",
  ".rar",
  ".gz",
  ".tar",
  ".bin",
  ".exe",
  ".so",
  ".wasm",
  ".mp3",
  ".mp4",
  ".wav",
  ".m4a",
  ".mkv",
  ".mov",
  ".webm",
  ".ogg",
  ".flac",
  ".bmp",
  ".avif",
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
]);

export function usableAttachmentPath(path: string): boolean {
  return (
    path.length > 0 &&
    Buffer.byteLength(path, "utf8") <= 4096 &&
    !UNSAFE.test(path) &&
    !path
      .split("/")
      .some((part) => part === ".." || part.toLowerCase() === ".git")
  );
}

export function attachmentCandidate(
  path: string,
  kind: "directory" | "file",
): AttachmentCandidate {
  const ext = extname(path).toLowerCase();
  return kind === "directory"
    ? { path, kind }
    : {
        path,
        kind,
        media: image.has(ext)
          ? "image"
          : ext === ".pdf"
            ? "pdf"
            : binary.has(ext)
              ? "unsupported"
              : "text",
      };
}

/** Terminal drag/paste is still an edit, not a read: accept one explicit
 * local filesystem spelling and leave normal text or shell syntax alone. */
export function pastedAttachmentPath(value: string): string | undefined {
  let path = value.trim();
  if (path.startsWith("file:")) {
    try {
      const url = new URL(path);
      if (url.search || url.hash || url.hostname) return;
      path = fileURLToPath(url);
    } catch {
      return;
    }
  } else {
    const quote = path[0];
    if (
      (quote === "'" || quote === '"') &&
      path.endsWith(quote) &&
      !path.slice(1, -1).includes(quote)
    ) {
      path = path.slice(1, -1);
    } else if (/\s/u.test(path.replaceAll("\\ ", ""))) return;
    // Terminal emulators often emit an escaped space for a dropped path.
    path = path.replaceAll("\\ ", " ");
    if (path.startsWith("~/")) path = homedir() + path.slice(1);
  }
  return isAbsolute(path) && usableAttachmentPath(path) ? path : undefined;
}

export async function attachmentCandidates(
  ctx: Pick<ExtensionContext, "cwd">,
  query: string,
  signal: AbortSignal,
): Promise<AttachmentCandidate[]> {
  if (query && !usableAttachmentPath(query)) return [];
  const expanded = query.startsWith("~/") ? homedir() + query.slice(1) : query;
  const scoped = relativeWorkspacePath(ctx.cwd, expanded);
  if (isAbsolute(scoped)) {
    // An explicitly typed external name may be selected, but no external
    // stat, enumeration or byte read happens in the editor.
    if (scoped.endsWith("/") || !basename(scoped)) return [];
    const candidate = attachmentCandidate(scoped, "file");
    return [
      candidate.media === "text" || candidate.media === "image"
        ? candidate
        : { ...candidate, media: "unsupported" },
    ];
  }
  const prefix = scoped.replace(/^(?:\.\/)+/u, "");
  const split = prefix.lastIndexOf("/");
  const directory = split < 0 ? "." : prefix.slice(0, split) || ".";
  const fragment = (
    split < 0 ? prefix : prefix.slice(split + 1)
  ).toLocaleLowerCase();
  const params = { path: directory, limit: 500 };
  const hits: AttachmentCandidate[] = [];
  try {
    const page = parseListing(
      await request("fs.list", ctx.cwd, signal, { params, timeoutMs: 2000 }),
      params,
    );
    for (const { name, kind } of page.entries) {
      const path = directory === "." ? name : directory + "/" + name;
      if (
        (kind !== "file" && kind !== "directory") ||
        !usableAttachmentPath(path) ||
        name.startsWith(".") ||
        !name.toLocaleLowerCase().includes(fragment)
      )
        continue;
      hits.push(attachmentCandidate(path, kind));
    }
  } catch (error) {
    // Under a managed review, do not enumerate. An exact typed filename
    // remains useful because the backend independently reviews its content.
    if (
      error instanceof HarmonyError &&
      error.code === "permission_required" &&
      fragment &&
      extname(prefix)
    ) {
      return [attachmentCandidate(prefix, "file")];
    }
  }
  if (
    hits.length >= 10 ||
    !fragment ||
    signal.aborted ||
    /[[\]{}*?\\]/u.test(fragment)
  )
    return hits;
  try {
    const search = {
      path: directory,
      pattern: "*" + fragment + "*",
      limit: 32,
    };
    const found = parseSearch(
      "fs.find",
      await request("fs.find", ctx.cwd, signal, {
        params: search,
        timeoutMs: 2000,
      }),
      search,
    );
    const seen = new Set(hits.map((item) => item.path));
    if ("paths" in found)
      for (const path of found.paths) {
        if (!seen.has(path) && usableAttachmentPath(path))
          hits.push(attachmentCandidate(path, "file"));
      }
  } catch {
    /* Best-effort search within the same workspace. */
  }
  return signal.aborted ? [] : hits;
}
