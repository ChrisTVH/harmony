import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { KnowledgeOutbound } from "../../knowledge/outbound.ts";
import {
  restrictedDelivery,
  type Transcript,
} from "../../interaction/delivery.ts";
import {
  CandidateState,
  PublicState,
  SECONDARY_TOOL as NAME,
} from "./tool-contract.ts";

const WITHHELD = "[Harmony: secondary output was not retained for replay.]";
const MARKER = "harmony_secondary_delivery";
const DIAGNOSTIC = "[Harmony: secondary operation refused or interrupted.]";

const Text = Type.Object(
  { type: Type.Literal("text"), text: Type.String() },
  { additionalProperties: false },
);
const Receipt = Type.Object(
  { [MARKER]: Type.String() },
  { additionalProperties: false },
);
const Diagnostic = Type.Object(
  { harmony_secondary_error: Type.Literal(true) },
  { additionalProperties: false },
);
const Empty = Type.Object({}, { additionalProperties: false });

// Require the exact public status or receipt, not merely a marker on arbitrary text.
function unretained(message: Transcript): boolean {
  if (message.role !== "toolResult" || message.toolName !== NAME) return false;
  if (
    !Array.isArray(message.content) ||
    message.content.length !== 1 ||
    !Value.Check(Text, message.content[0])
  )
    return true;
  const text = message.content[0].text;
  return !(
    ((Value.Check(PublicState, message.details) ||
      Value.Check(CandidateState, message.details)) &&
      text === JSON.stringify(message.details)) ||
    (Value.Check(Receipt, message.details) && text === WITHHELD) ||
    (message.isError === true &&
      ((Value.Check(Diagnostic, message.details) && text === DIAGNOSTIC) ||
        (Value.Check(Empty, message.details) &&
          text === "Tool harmony_delegate not found")))
  );
}

export function secondaryDelivery(): ReturnType<typeof restrictedDelivery> {
  return restrictedDelivery(
    MARKER,
    WITHHELD,
    (msg) => msg.role === "toolResult" && msg.toolName === NAME,
    unretained,
  );
}

export function registerSecondaryErrorRedaction(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => {
    if (event.toolName === NAME && event.isError) {
      return {
        content: [{ type: "text", text: DIAGNOSTIC }],
        details: { harmony_secondary_error: true },
      };
    }
  });
}

export function registerSecondaryHistory(
  pi: ExtensionAPI,
  delivery: ReturnType<typeof restrictedDelivery>,
  current: (ctx: ExtensionContext) => boolean,
  outbound: KnowledgeOutbound<ExtensionContext>,
): void {
  pi.on("agent_end", (_event, ctx) => delivery.clear(ctx));
  pi.on("before_provider_request", async (_event, ctx) => {
    if (await outbound.allowsRequest(ctx.sessionManager, ctx)) return;
    try {
      ctx.abort();
    } catch {
      /* Still withhold the request payload. */
    }
    return {};
  });
  pi.on("context", async (event, ctx) => {
    outbound.begin(ctx.sessionManager);
    if (!current(ctx)) delivery.clear(ctx);
    const messages = await delivery.projectChecked(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (
      outbound.blocksWarming(ctx.sessionManager) ||
      delivery.used(ctx) ||
      ctx.sessionManager
        .getBranch()
        .some((entry) => entry.type === "message" && unretained(entry.message))
    )
      return { action: "stop" };
  });
  pi.on("session_before_compact", ({ preparation }) => {
    if (
      preparation.messagesToSummarize.some(unretained) ||
      preparation.turnPrefixMessages.some(unretained)
    )
      return { cancel: true };
  });
  pi.on("session_before_tree", ({ preparation }) => {
    if (
      preparation.userWantsSummary &&
      preparation.entriesToSummarize.some(
        (entry) => entry.type === "message" && unretained(entry.message),
      )
    )
      return { cancel: true };
  });
}
