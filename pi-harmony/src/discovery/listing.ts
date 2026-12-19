import type { ScratchQuery } from "../scratch/runtime.ts";
import { listScratch } from "../scratch/query.ts";
import { isScratchPath } from "../scratch/route.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { codeModeEnabled, SCRIPT_LIST } from "../codemode/policy.ts";
import { realpathSync } from "node:fs";
import { publicTransportError } from "../transport/frame.ts";
import { HarmonyError, request } from "../transport/request.ts";
import { JsonlSessionClient } from "../transport/session.ts";
import {
  physicalDestination,
  recipientLabel,
  restrictedDelivery,
  sameDestination,
} from "../interaction/delivery.ts";
import { directReview } from "../interaction/review.ts";
import { quotedField } from "../interaction/quote.ts";
import {
  GROUP_LIST_RETRY,
  type WorkspaceQueryGroup,
} from "../interaction/workspace-query-group.ts";
import { workspaceLookup } from "../permissions/workspace-path.ts";
import {
  decideStanding,
  saveStanding,
  standingEnabled,
} from "../permissions/operator.ts";
import { permissive } from "../preferences/operator.ts";
import { exactGrant } from "../permissions/store.ts";
import {
  LIST_TOOL as TOOL,
  ListParameters,
  parseListing,
  parseListReview,
  type ListRequest,
} from "./schema.ts";
import {
  ListInput,
  scheduleNested,
  schedulingDetached,
} from "../codemode/continuations/continuation-task.ts";
import { Value } from "typebox/value";
import { renderDiscovery } from "./search.ts";

const INTERRUPTED =
  "Directory listing interrupted before delivery. No entries were shared.";
const MARKER = "harmony_list_delivery";
const RECEIPT =
  "[Harmony: approved directory entries were not retained for replay.]";
const delivery = restrictedDelivery(
  MARKER,
  RECEIPT,
  (msg) => msg.role === "toolResult" && msg.toolName === TOOL,
  (msg) =>
    !!msg.details && typeof msg.details === "object" && MARKER in msg.details,
);

async function list(
  id: string,
  input: ListRequest,
  signal: AbortSignal | undefined,
  ctx: ExtensionContext,
  allowReview = true,
  scratch?: ScratchQuery,
  grouped = false,
): Promise<AgentToolResult<unknown>> {
  if (isScratchPath(input.path)) {
    if (!allowReview || !scratch || !Value.Check(ListParameters, input))
      throw new Error("Invalid private scratch listing.");
    const path = input.path;
    return scratch(ctx, TOOL, id, signal, (store) =>
      listScratch(store, path, input),
    );
  }
  const sameBranch = delivery.fence(ctx);
  try {
    const result = parseListing(
      await request("fs.list", ctx.cwd, signal, { id, params: input }),
      input,
    );
    return {
      content: [{ type: "text", text: renderDiscovery(result) }],
      details: result,
    };
  } catch (error) {
    if (
      !(error instanceof HarmonyError) ||
      error.code !== "permission_required"
    )
      throw error;
    if (grouped)
      throw publicTransportError(GROUP_LIST_RETRY, "permission_required");
    if (!ctx.hasUI || !allowReview) throw error;
  }
  const recipient = physicalDestination(ctx.model);
  if (!recipient)
    throw new Error("An approved listing requires a verified model recipient.");
  const assertCurrent = () => {
    signal?.throwIfAborted();
    ctx.signal?.throwIfAborted();
    if (!sameBranch())
      throw new Error(
        "The directory listing no longer belongs to this session branch.",
      );
    if (!sameDestination(ctx.model, recipient))
      throw new Error("The selected model changed; request the listing again.");
  };
  const deadline = () =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000);
  const client = new JsonlSessionClient(
    ctx.cwd,
    { HARMONY_TERMINAL_TRUSTED: "0" },
    "Harmony listing",
    true,
  );
  let remember: (() => void) | undefined;
  let content: { type: "text"; text: string }[];
  try {
    const preview = parseListReview(
      await client.request("fs.list_prepare", input, deadline()),
      input,
      realpathSync(ctx.cwd),
    );
    assertCurrent();
    const grant =
      preview.review_required === false &&
      standingEnabled(ctx, "remember_directory_listings")
        ? exactGrant(
            preview.standing,
            ctx.cwd,
            "list.page",
            [preview.path, preview.after, preview.limit, recipient],
            JSON.stringify([
              preview.path,
              preview.after,
              preview.limit,
              recipientLabel(recipient),
            ]),
          )
        : undefined;
    const detail = [
      "Scope: one page of names and entry types; no recursion or file contents",
      "Working directory: " + quotedField(preview.workspace),
      "Directory: " + quotedField(preview.path),
      "After: " +
        (preview.after === null ? "(first page)" : quotedField(preview.after)),
      "Maximum entries: " + preview.limit,
      "Model: " + quotedField(recipientLabel(recipient)),
      ...(grant
        ? [
            grant.label,
            "Always allows this same page to include future entries.",
          ]
        : []),
    ].join("\n");
    const choice =
      preview.review_required === false && permissive(ctx, "discovery")
        ? "once"
        : await decideStanding(
            ctx,
            "Send this directory page to the selected model?",
            detail,
            "List this page once",
            "remember_directory_listings",
            signal,
            grant,
            directReview(INTERRUPTED),
          );
    if (!choice)
      throw new Error(
        signal?.aborted || ctx.signal?.aborted
          ? INTERRUPTED
          : "Directory listing declined: the operator cancelled the review. No entries were shared. Do not retry through another tool.",
      );
    assertCurrent();
    const result = parseListing(
      await client.request(
        "fs.list_approve",
        { review_id: preview.review_id },
        deadline(),
      ),
      input,
    );
    content = [{ type: "text", text: renderDiscovery(result) }];
    if (choice === "remember")
      remember = () => saveStanding(ctx, "remember_directory_listings", grant);
  } finally {
    await client.close(true);
  }
  assertCurrent();
  const staged = delivery.stage(ctx, TOOL, id, recipient, content);
  remember?.();
  return staged;
}

export function registerListing(
  pi: ExtensionAPI,
  scratch?: ScratchQuery,
  queries?: WorkspaceQueryGroup,
): void {
  pi.on("context", (event, ctx) => {
    const messages = delivery.project(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (delivery.used(ctx)) return { action: "stop" };
  });
  pi.on("agent_end", (_event, ctx) => {
    delivery.clear(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    delivery.clear(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    delivery.clear(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    delivery.clear(ctx);
  });
  pi.registerTool({
    name: TOOL,
    label: "List workspace directory",
    description:
      "List one directory without following links. Pass next_after as after for the next page. Call alone for virtual /tmp/harmony or if a review is required; approval covers only this page.",
    parameters: ListParameters,
    executionMode: "sequential",
    execute: (id, params, signal, _update, ctx) =>
      list(
        id,
        isScratchPath(params.path) ? params : workspaceLookup(ctx.cwd, params),
        signal,
        ctx,
        true,
        scratch,
        queries?.has(id),
      ),
  });
  if (codeModeEnabled())
    pi.registerTool({
      name: SCRIPT_LIST,
      label: "Harmony Script List",
      description:
        "List one allowed workspace directory page without following links or prompting for approval.",
      exposure: "codemode",
      parameters: ListParameters,
      async execute(id, params, signal, _update, ctx) {
        if (isScratchPath(params.path))
          throw new Error("Private scratch is not available to Code Mode.");
        if (schedulingDetached()) {
          signal?.throwIfAborted();
          const args = {
            path: params.path ?? ".",
            ...(params.after === undefined ? {} : { after: params.after }),
            limit: params.limit ?? 16,
          };
          if (
            !Value.Check(ListInput, args) ||
            !(await scheduleNested({ name: SCRIPT_LIST, args }))
          ) {
            throw new Error("Invalid detached directory page.");
          }
          return {
            content: [
              {
                type: "text",
                text: "The limited workspace page was scheduled.",
              },
            ],
            details: {},
          };
        }
        return list(id, params, signal, ctx, false);
      },
    });
}
