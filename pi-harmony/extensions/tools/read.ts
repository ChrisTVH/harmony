import { isAbsolute } from "node:path";
import { relativeWorkspacePath } from "../../src/permissions/workspace-path.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";
import { readExternalOnce } from "../../src/read/external-once.ts";
import type { ScratchAccess, ScratchQuery } from "../../src/scratch/runtime.ts";
import {
  isScratchAttachmentPath,
  isScratchPath,
} from "../../src/scratch/route.ts";
import { readScratch } from "../../src/scratch/query.ts";
import { Value } from "typebox/value";
import { notifyOperator } from "../../src/tui/host/operator.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { codeModeEnabled, SCRIPT_READ } from "../../src/codemode/policy.ts";
import { quotedReadField, readWithApproval } from "../../src/read/approval.ts";

import {
  GROUP_READ_RETRY,
  type WorkspaceQueryGroup,
} from "../../src/interaction/workspace-query-group.ts";
import { publicTransportError } from "../../src/transport/frame.ts";
import { HarmonyError } from "../../src/transport/request.ts";
import { JsonlSessionClient } from "../../src/transport/session.ts";
import { parseTextPage, type TextPage } from "../../src/read/schema.ts";
import {
  clearReadDelivery,
  hasLegacyReadContent,
  hasRestrictedDelivery,
  projectReadDelivery,
  readAuthority,
  readDeliveryFence,
  readDestination,
  recipientLabel,
  sameDestination,
  sanitizeReadError,
  transientRead,
} from "../../src/read/delivery.ts";
import { toolPreferences } from "../../src/preferences/operator.ts";
import { registerVisualRead } from "../../src/read/visual.ts";

function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === "\n" || char === "\t"
      ? char
      : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

function render(page: TextPage): string {
  const lines = page.content ? page.content.split(/\r?\n/u) : [];
  if (page.content.endsWith("\n")) lines.pop();
  const listing = lines.map(
    (line, i) => `${page.offset + i}: ${visible(line)}`,
  );
  if (page.oversized) {
    const { line, bytes, excerpt, line_byte_offset, next_line_byte_offset } =
      page.oversized;
    const end = line_byte_offset + Buffer.byteLength(excerpt, "utf8");
    listing.push(
      `${line}: [Line bytes ${line_byte_offset} to ${end - 1} of ${bytes}] ${quotedReadField(excerpt)}`,
    );
    if (next_line_byte_offset !== null) {
      listing.push(
        `[Continue this line with offset: ${line}, line_byte_offset: ${next_line_byte_offset}]`,
      );
      return listing.join("\n");
    }
  }
  if (page.next !== null)
    listing.push(`[Continue reading with offset: ${page.next}]`);
  return listing.join("\n") || "[Empty file]";
}

function renderPage(page: TextPage): string {
  switch (page.kind) {
    case "text":
      return render(page);
    case "docx_text":
      return `DOCX document body (text only)\n${render(page)}`;
    case "document_text": {
      const format = page.format.toUpperCase();
      if (!("page" in page)) return `${format} (text only)\n${render(page)}`;
      const section =
        page.format === "pptx" || page.format === "ppt" ? "slide" : "sheet";
      const next =
        page.next_page === null ? "" : `\n[Next ${section}: ${page.next_page}]`;
      return `${format} ${section} ${page.page}/${page.page_count}\n${render(page)}${next}`;
    }
    case "pdf_text": {
      const body =
        page.content || page.oversized
          ? render(page)
          : "[No extractable text. A vision-capable model can inspect this page with harmony_view.]";
      const next =
        page.next_page === null ? "" : `\n[Next PDF page: ${page.next_page}]`;
      return `PDF page ${page.page}/${page.page_count}\n${body}${next}`;
    }
  }
}

const TextParameters = Type.Object(
  {
    path: Type.String({
      minLength: 1,
      maxLength: 4096,
      description:
        "Workspace-relative path, private /tmp/harmony/ text file, or exact absolute path for a reviewed external text read; directories and symlinks are not read.",
    }),
    offset: Type.Optional(
      Type.Integer({
        minimum: -16777216,
        maximum: 16777216,
        description:
          "One-based line or negative offset from the end; default 1.",
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 2000,
        description:
          "Maximum lines per page. If omitted, uses the operator preference (baseline 2000). The byte limit also applies.",
      }),
    ),
    line_byte_offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        maximum: 16777215,
        description:
          "Text only: byte index within the positive offset line; follow the returned line continuation.",
      }),
    ),
    page: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 1_000_000,
        description:
          "PDF page, PPT/PPTX slide, or XLSX sheet number (default 1).",
      }),
    ),
  },
  { additionalProperties: false },
);

async function executeTextRead(
  id: string,
  params: Static<typeof TextParameters>,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  allowReview: boolean,
  scratch?: ScratchQuery,
  grouped = false,
): Promise<AgentToolResult<unknown>> {
  if (isScratchPath(params.path)) {
    if (!allowReview || !scratch || !Value.Check(TextParameters, params))
      throw new Error("Invalid private scratch read.");
    return scratch(ctx, "harmony_read", id, signal, (store) =>
      readScratch(
        store,
        params.path,
        params,
        params.limit ?? toolPreferences(ctx).read.default_lines,
      ),
    );
  }
  const input = {
    ...params,
    limit: params.limit ?? toolPreferences(ctx).read.default_lines,
  };
  const client = new JsonlSessionClient(
    ctx.cwd,
    { HARMONY_TERMINAL_TRUSTED: "0" },
    "Harmony read",
    true,
  );
  const destination = readDestination(ctx.model);
  const assertAuthority = readAuthority(ctx);
  const sameBranch = readDeliveryFence(ctx);
  const assertCurrent = (): void => {
    assertAuthority();
    signal?.throwIfAborted();
    ctx.signal?.throwIfAborted();
    if (!sameBranch())
      throw new Error(
        "The file review no longer belongs to this session branch.",
      );
    if (!destination || !sameDestination(ctx.model, destination)) {
      throw new Error("The selected model changed; request the file again.");
    }
  };
  let read;
  try {
    read = await readWithApproval(
      client,
      { ...input, view: "text" },
      ctx,
      signal,
      destination
        ? {
            label: () => recipientLabel(destination),
            assertCurrent,
            destination,
          }
        : undefined,
      allowReview && !grouped,
    );
  } catch (error) {
    if (
      grouped &&
      error instanceof HarmonyError &&
      error.code === "permission_required"
    )
      throw publicTransportError(GROUP_READ_RETRY, "permission_required");
    throw error;
  } finally {
    await client.close(true);
  }
  read.active.throwIfAborted();
  const result = parseTextPage(read.result, input);
  const content = [{ type: "text" as const, text: renderPage(result) }];
  if (read.kind === "reviewed") {
    if (!allowReview)
      throw new Error("Reviewed reads must be top-level calls.");
    assertCurrent();
    if (!destination)
      throw new Error(
        "An approved file read requires a verified model recipient.",
      );
    const staged = transientRead(
      ctx,
      id,
      destination,
      content,
      { path: params.path, reviewed: true },
      assertAuthority,
    );
    read.remember?.();
    return staged;
  }
  const { content: _source, ...details } = result;
  return { content, details: { ...details, harmony_read_unreviewed: true } };
}

export default function (
  pi: ExtensionAPI,
  scratch?: ScratchQuery,
  queries?: WorkspaceQueryGroup,
  attachments?: Pick<ScratchAccess, "readAttachment" | "viewAttachment">,
): void {
  if (process.platform !== "linux") return;
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const profile = launchProfile(rules);
  const primary = primaryScope(pi, profile, rules);
  pi.on("tool_result", (event) =>
    sanitizeReadError({ ...event, role: "toolResult" }),
  );
  pi.on("context", async (event, ctx) => {
    const messages = await projectReadDelivery(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (hasRestrictedDelivery(ctx)) return { action: "stop" };
  });
  pi.on("agent_end", (_event, ctx) => {
    clearReadDelivery(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    clearReadDelivery(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    clearReadDelivery(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clearReadDelivery(ctx);
  });
  const stopLegacySummary = (ctx: ExtensionContext) => {
    notifyOperator(
      ctx.ui,
      "Summary blocked: this branch contains older file results without a verified recipient. Use a new session or switch branches without summarizing.",
      "warning",
    );
    return { cancel: true };
  };
  pi.on("session_before_compact", ({ preparation }, ctx) => {
    if (
      preparation.messagesToSummarize.some(hasLegacyReadContent) ||
      preparation.turnPrefixMessages.some(hasLegacyReadContent)
    )
      return stopLegacySummary(ctx);
  });
  pi.on("session_before_tree", ({ preparation }, ctx) => {
    if (
      preparation.userWantsSummary &&
      preparation.entriesToSummarize.some(
        (entry) =>
          entry.type === "message" && hasLegacyReadContent(entry.message),
      )
    )
      return stopLegacySummary(ctx);
  });
  pi.registerTool({
    name: "harmony_read",
    label: "Harmony Read",
    executionMode: "sequential",
    description:
      "Read text or cached cell values from PDF, DOC/DOCX, RTF, ODT, PPT/PPTX, CSV, XLS/XLSX, UTF-8 text, or SVG. Negative offset counts from the end. Follow line_byte_offset to read a long line completely. Group only workspace queries; retry alone when approval is needed. A standalone call can also read private /tmp/harmony/ text; use line offset and limit only. For one external text file, make a standalone call with its exact absolute path and no other options; wait for operator review before using it.",
    parameters: TextParameters,
    execute: (id, params, signal, _update, ctx) => {
      if (
        Value.Check(TextParameters, params) &&
        isScratchAttachmentPath(params.path)
      ) {
        if (!attachments || queries?.has(id)) throw new Error(GROUP_READ_RETRY);
        return attachments.readAttachment(
          ctx,
          id,
          params,
          signal,
          params.limit ?? toolPreferences(ctx).read.default_lines,
        );
      }
      if (Value.Check(TextParameters, params) && !isScratchPath(params.path)) {
        const path = relativeWorkspacePath(ctx.cwd, params.path);
        if (path !== params.path)
          return executeTextRead(
            id,
            { ...params, path },
            signal,
            ctx,
            true,
            scratch,
            queries?.has(id),
          );
      }
      if (
        profile &&
        process.env.HARMONY_READ_ROOT &&
        Value.Check(TextParameters, params) &&
        isAbsolute(params.path) &&
        !isScratchPath(params.path) &&
        Object.keys(params).length === 1
      ) {
        if (queries?.has(id)) throw new Error(GROUP_READ_RETRY);
        return readExternalOnce(
          ctx,
          id,
          params.path,
          signal,
          () =>
            Boolean(profile) &&
            rules === process.env.HARMONY_PERMISSION_RULES &&
            primary.check(ctx),
        );
      }
      return executeTextRead(
        id,
        params,
        signal,
        ctx,
        true,
        scratch,
        queries?.has(id),
      );
    },
  });
  if (codeModeEnabled())
    pi.registerTool({
      name: SCRIPT_READ,
      label: "Harmony Script Read",
      description:
        "Read a workspace text page under an existing allow rule. A review or standing approval cannot be used by a script.",
      exposure: "codemode",
      parameters: TextParameters,
      execute: (id, params, signal, _update, ctx) =>
        executeTextRead(id, params, signal, ctx, false),
    });
  registerVisualRead(pi, attachments?.viewAttachment);
}
