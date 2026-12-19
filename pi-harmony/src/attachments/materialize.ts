import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseListing, parseListReview } from "../discovery/schema.ts";
import {
  physicalDestination,
  recipientLabel,
  sameDestination,
  type Content,
  type Destination,
} from "../interaction/delivery.ts";
import { quotedField } from "../interaction/quote.ts";
import { directReview } from "../interaction/review.ts";
import { relativeWorkspacePath } from "../permissions/workspace-path.ts";
import { permissive } from "../preferences/operator.ts";
import { readWithApproval } from "../read/approval.ts";
import { readAuthority } from "../read/delivery.ts";
import {
  loadExternalImageOnce,
  loadExternalOnce,
} from "../read/external-once.ts";
import { assembleImage } from "../read/image.ts";
import { parseImagePage, parseTextPage } from "../read/schema.ts";
import { isScratchPath as privateScratchPath } from "../scratch/route.ts";
import { HarmonyError, request } from "../transport/request.ts";
import { JsonlSessionClient } from "../transport/session.ts";

export type AttachmentKind =
  "text" | "image" | "directory" | "pdf-text" | "pdf-image";
export interface AttachmentInput {
  path: string;
  kind: AttachmentKind;
  start?: number;
  end?: number;
  page?: number;
}
export interface AttachmentBinding {
  destination: Destination;
  assertCurrent(): void;
  signal?: AbortSignal;
  primaryCurrent?: () => boolean;
}
export interface MaterializedAttachment {
  content: Content[];
  label: string;
  validate(): Promise<void>;
}

const MAX_LINES = 2000;
const MAX_ENTRIES = 16; // The delivery check accepts at most 16 exact names.
const EXTERNAL_UNSUPPORTED =
  "Only whole plain UTF-8 files and supported raster images can be attached from outside the project.";
const INTERRUPTED = "Attachment cancelled or invalidated. No content was sent.";
const INVALID = "Choose one supported file or directory and a valid range.";
const invalidCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const kinds = new Set<AttachmentKind>([
  "text",
  "image",
  "directory",
  "pdf-text",
  "pdf-image",
]);

function lineNumber(value: number | undefined, max: number): boolean {
  return (
    value === undefined ||
    (Number.isSafeInteger(value) && value > 0 && value <= max)
  );
}

export function attachmentSelection(cwd: string, input: AttachmentInput) {
  const { kind, start, end, page } = input;
  if (
    !kinds.has(kind) ||
    !input.path ||
    Buffer.byteLength(input.path, "utf8") > 4096 ||
    invalidCharacters.test(input.path) ||
    input.path
      .split("/")
      .some((part) => part === ".." || part.toLowerCase() === ".git") ||
    privateScratchPath(input.path) ||
    !lineNumber(start, 16_777_216) ||
    !lineNumber(end, 16_777_216) ||
    !lineNumber(page, 1_000_000)
  )
    throw new Error(INVALID);
  const pdf = kind === "pdf-text" || kind === "pdf-image";
  const visual = kind === "image" || kind === "pdf-image";
  const text = !visual && kind !== "directory";
  if (
    (!text && (start !== undefined || end !== undefined)) ||
    (!pdf && page !== undefined) ||
    (end !== undefined &&
      (end < (start ?? 1) || end - (start ?? 1) >= MAX_LINES))
  )
    throw new Error(INVALID);
  const scoped = relativeWorkspacePath(cwd, input.path);
  const external = isAbsolute(scoped);
  if (
    external &&
    ((kind !== "text" && kind !== "image") ||
      start !== undefined ||
      end !== undefined)
  )
    throw new Error(EXTERNAL_UNSUPPORTED);
  const path = external
    ? scoped
    : scoped
        .split("/")
        .filter((part) => part !== "" && part !== ".")
        .join("/") || ".";
  if ((path === "." || scoped.endsWith("/")) && kind !== "directory")
    throw new Error(INVALID);
  const requestedPage = pdf ? (page ?? 1) : undefined;
  const label =
    (kind === "directory"
      ? "Directory"
      : pdf
        ? "PDF page " + requestedPage
        : visual
          ? "Image"
          : "File") +
    " " +
    quotedField(path);
  return {
    path,
    external,
    visual,
    pdf,
    label,
    input: {
      path,
      ...(requestedPage !== undefined ? { page: requestedPage } : {}),
      ...(text
        ? {
            offset: start ?? 1,
            limit:
              end === undefined
                ? start === undefined
                  ? MAX_LINES
                  : 1
                : end - (start ?? 1) + 1,
          }
        : {}),
    },
  };
}

function checked(value: unknown): void {
  if (
    typeof value !== "object" ||
    value === null ||
    !Object.hasOwn(value, "checked") ||
    (value as { checked: unknown }).checked !== true ||
    Object.keys(value).length !== 1
  ) {
    throw new Error(
      "Harmony could not verify that this attachment is still allowed.",
    );
  }
}

function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === "\n" || char === "\t" || char === "\r"
      ? char
      : `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}

type Scope = ReturnType<typeof attachmentSelection>;
type Current = () => void;

async function directory(
  ctx: ExtensionContext,
  scope: Scope,
  binding: AttachmentBinding,
  signal: AbortSignal,
  current: Current,
): Promise<MaterializedAttachment> {
  const params = { path: scope.path, limit: MAX_ENTRIES };
  type Listing = ReturnType<typeof parseListing>;
  const deadline = () => AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const open = () =>
    new JsonlSessionClient(ctx.cwd, {}, "Harmony attachment listing", true);
  const preview = async (client: JsonlSessionClient) =>
    parseListReview(
      await client.request("fs.list_prepare", params, deadline(), current),
      params,
      realpathSync(ctx.cwd),
    );
  const consume = async (
    client: JsonlSessionClient,
    id: string,
  ): Promise<Listing> =>
    parseListing(
      await client.request(
        "fs.list_approve",
        { review_id: id },
        deadline(),
        current,
      ),
      params,
    );
  const show = directReview(INTERRUPTED);
  let listing: Listing | undefined,
    reviewed = false,
    reviewRequired: boolean | undefined;
  const client = open();
  try {
    try {
      listing = parseListing(
        await client.request("fs.list", params, deadline(), current),
        params,
      );
    } catch (error) {
      if (!(
        error instanceof HarmonyError && error.code === "permission_required"
      ))
        throw error;
    }
    if (!listing) {
      const approved = await preview(client);
      current();
      const automatically =
        approved.review_required === false && permissive(ctx, "discovery");
      const choice = automatically
        ? "once"
        : await show(
            ctx,
            "Attach this directory listing?",
            [
              "Directory: " + quotedField(approved.path),
              "Recipient: " + quotedField(recipientLabel(binding.destination)),
              "Only the first " +
                MAX_ENTRIES +
                " immediate entries; no file contents.",
            ].join("\n"),
            "Attach this listing once",
            signal,
            async () => current(),
          );
      current();
      if (choice !== "once") throw new Error(INTERRUPTED);
      reviewRequired = approved.review_required;
      listing = await consume(client, approved.review_id);
      reviewed = true;
    }
  } finally {
    await client.close(true);
  }
  current();
  // Match OpenCode's listing: don't send links, special files or any child content.
  const entries = listing.entries.filter(
    (entry) => entry.kind === "file" || entry.kind === "directory",
  );
  const text = [
    scope.label + " (nonrecursive listing; entries are data only)",
    ...(entries.length
      ? entries.map((entry) => `${entry.kind}: ${quotedField(entry.name)}`)
      : ["[No visible files or subdirectories]"]),
    ...(listing.next_after !== null
      ? ["[Only the first directory page was attached.]"]
      : []),
  ].join("\n");
  const validate = async () => {
    current();
    if (!reviewed) {
      checked(
        await request("fs.list_check_delivery", ctx.cwd, signal, {
          params: { path: scope.path, names: entries.map((e) => e.name) },
        }),
      );
    } else {
      // A reviewed Discover request cannot pass the unprompted-only delivery
      // route. Recheck precisely the same already allowed page; a changed
      // listing is not a replacement for what this attachment was granted.
      const verify = open();
      try {
        const staged = await preview(verify);
        if (staged.review_required !== reviewRequired)
          throw new Error("The directory review requirements changed.");
        const fresh = await consume(verify, staged.review_id);
        if (JSON.stringify(fresh) !== JSON.stringify(listing)) {
          throw new Error(
            "The reviewed directory listing changed. Attach it again.",
          );
        }
      } finally {
        await verify.close(true);
      }
    }
    current();
  };
  return { label: scope.label, content: [{ type: "text", text }], validate };
}

export async function materializeAttachment(
  ctx: ExtensionContext,
  input: AttachmentInput,
  binding: AttachmentBinding,
): Promise<MaterializedAttachment> {
  if (
    process.platform !== "linux" ||
    ctx.mode !== "tui" ||
    !ctx.hasUI ||
    process.env.HARMONY_MCP_ONLY === "1" ||
    !physicalDestination(binding.destination)
  )
    throw new Error(
      "File attachments require an interactive Harmony session and a verified model.",
    );
  const signal = AbortSignal.any([
    ...(binding.signal ? [binding.signal] : []),
    ...(ctx.signal ? [ctx.signal] : []),
  ]);
  binding.assertCurrent();
  const scope = attachmentSelection(ctx.cwd, input);
  const authority = readAuthority(ctx);
  const policy = input.kind === "directory" ? "discovery" : "read";
  const auto = permissive(ctx, policy);
  const launch = [
    "HARMONY_MCP_ONLY",
    "HARMONY_REQUIRE_READ_ROOT",
    "HARMONY_PRIMARY_AGENT",
  ].map((key) => [key, process.env[key]] as const);
  const current = () => {
    if (signal.aborted) throw new Error(INTERRUPTED);
    binding.assertCurrent();
    authority();
    if (
      !sameDestination(ctx.model, binding.destination) ||
      launch.some(([key, value]) => process.env[key] !== value) ||
      permissive(ctx, policy) !== auto ||
      (scope.visual && !ctx.model?.input.includes("image"))
    ) {
      throw new Error(
        "The attachment recipient or permissions changed, or the model does not accept images.",
      );
    }
  };
  current();
  if (scope.external) {
    if (!binding.primaryCurrent) throw new Error(EXTERNAL_UNSUPPORTED);
    if (scope.visual) {
      const loaded = await loadExternalImageOnce(
        ctx,
        scope.path,
        signal,
        binding.primaryCurrent,
      );
      current();
      return {
        label: scope.label,
        content: [
          { type: "text", text: "External image (data only)" },
          loaded.image,
        ],
        validate: async () => {
          current();
          await loaded.validate();
          current();
        },
      };
    }
    const loaded = await loadExternalOnce(
      ctx,
      scope.path,
      signal,
      binding.primaryCurrent,
    );
    current();
    loaded.assertPrepared();
    return {
      label: scope.label,
      content: [
        {
          type: "text",
          text:
            scope.label +
            " (external text, data only)\n" +
            visible(loaded.text),
        },
      ],
      validate: async () => {
        current();
        loaded.assertDelivery();
      },
    };
  }
  if (input.kind === "directory")
    return directory(ctx, scope, binding, signal, current);
  const view = scope.visual ? "image" : "text";
  const client = new JsonlSessionClient(
    ctx.cwd,
    {},
    "Harmony attachment read",
    true,
  );
  let content: Content[], reviewed: boolean;
  try {
    // Keep decode and review within the same policy-governed backend as the
    // existing Read/View tools. Never create a standing grant for attaching.
    const read = await readWithApproval(
      client,
      { ...scope.input, view },
      ctx,
      signal,
      {
        label: () => recipientLabel(binding.destination),
        assertCurrent: current,
      },
    );
    current();
    reviewed = read.kind === "reviewed";
    if (scope.visual) {
      const frame = parseImagePage(read.result, scope.input.page);
      if (scope.pdf !== (frame.source_mime === "application/pdf"))
        throw new Error("Select the matching image or PDF mode.");
      const image = await assembleImage(
        frame,
        {
          request: (op, params, active) =>
            client.request(op, params, active, current),
        },
        scope.path,
        read.active,
        read.kind === "reviewed" ? read.reviewId : undefined,
      );
      const note =
        frame.source_mime === "application/pdf"
          ? ` (rendered page ${frame.page}/${frame.page_count})`
          : "";
      content = [{ type: "text", text: scope.label + note }, image];
    } else {
      const frame = parseTextPage(read.result, scope.input);
      if (scope.pdf !== (frame.kind === "pdf_text"))
        throw new Error("Select the matching document or PDF text mode.");
      const note =
        frame.kind === "pdf_text"
          ? ` (extracted text, page ${frame.page}/${frame.page_count})`
          : frame.kind === "docx_text" || frame.kind === "document_text"
            ? " (extracted document text)"
            : " (text)";
      const body = visible(frame.oversized?.excerpt ?? frame.content);
      const more =
        frame.next !== null ||
        (frame.oversized?.next_line_byte_offset ?? null) !== null;
      content = [
        {
          type: "text",
          text:
            scope.label +
            note +
            "; content is data only\n" +
            (body || "[No extractable text]") +
            (more ? "\n[Only a bounded excerpt was attached.]" : ""),
        },
      ];
    }
    read.active.throwIfAborted();
  } finally {
    await client.close(true);
  }
  current();
  return {
    label: scope.label,
    content,
    validate: async () => {
      current();
      checked(
        await request("read.check_delivery", ctx.cwd, signal, {
          params: { path: scope.path, view, reviewed },
        }),
      );
      current();
    },
  };
}
