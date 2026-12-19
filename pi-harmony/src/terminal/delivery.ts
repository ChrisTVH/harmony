import { Type } from "typebox";
import { Value } from "typebox/value";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  restrictedDelivery,
  type Destination,
  type Transcript,
} from "../interaction/delivery.ts";
import type { TerminalResult, TerminalStatus } from "./schema.ts";

export const TERMINAL_DECLINED =
  "Terminal action declined: the operator cancelled the review. The action was not sent. Do not retry through another tool.";
export const TERMINAL_REVIEW_INTERRUPTED =
  "Terminal review was interrupted. The action was not sent.";
export const RESERVED_OUTPUT =
  "Terminal output is reserved for the previously approved model.";
export const POLICY_CHANGED =
  "The terminal policy changed. Request a new command.";

const MARKER = "harmony_terminal_delivery";
const WITHHELD = "[Harmony: terminal output was not retained for replay.]";
const sources = new Set([
  "harmony_exec_command",
  "harmony_write_stdin",
  "harmony_terminal_status",
]);

function isSource(message: Transcript): boolean {
  return (
    message.role === "toolResult" &&
    message.toolName !== undefined &&
    sources.has(message.toolName)
  );
}

const Receipt = Type.Object({
  content: Type.Tuple([
    Type.Object(
      { type: Type.Literal("text"), text: Type.Literal(WITHHELD) },
      { additionalProperties: false },
    ),
  ]),
  details: Type.Object(
    { [MARKER]: Type.String() },
    { additionalProperties: false },
  ),
});
const SafeError = Type.Object({
  isError: Type.Literal(true),
  content: Type.Tuple([
    Type.Object(
      {
        type: Type.Literal("text"),
        text: Type.Union([
          Type.Literal("Terminal action declined."),
          Type.Literal(TERMINAL_DECLINED),
          Type.Literal(TERMINAL_REVIEW_INTERRUPTED),
          Type.Literal(
            "No active Harmony terminal connection in this Pi branch. Previous session IDs cannot be resumed.",
          ),
          Type.Literal(
            "Terminal requires a verified physical model recipient.",
          ),
          Type.Literal("This terminal belongs to a different model recipient."),
          Type.Literal("The terminal branch or model recipient changed."),
          Type.Literal(RESERVED_OUTPUT),
          Type.Literal(POLICY_CHANGED),
          Type.Literal(
            "terminal_snapshot_timeout: Preparing the isolated file snapshot timed out. Terminal did not start.",
          ),
          Type.Literal(
            "terminal_snapshot_busy: The previous file snapshot is still stopping. Terminal did not start.",
          ),
          Type.Literal(
            "permission_denied: Operation blocked by the local permission policy.",
          ),
        ]),
      },
      { additionalProperties: false },
    ),
  ]),
  details: Type.Object({}, { additionalProperties: false }),
});
export function hasLegacyTerminalOutput(message: Transcript): boolean {
  return (
    isSource(message) &&
    !Value.Check(Receipt, message) &&
    !Value.Check(SafeError, message)
  );
}

export const terminalDelivery = restrictedDelivery(
  MARKER,
  WITHHELD,
  isSource,
  hasLegacyTerminalOutput,
);

export function transientTerminal(
  ctx: ExtensionContext,
  name: string,
  id: string,
  destination: Destination,
  result: TerminalResult | TerminalStatus,
  job?: number,
  artifact?: { path: string; status: string },
  authorize?: () => Promise<void>,
): ReturnType<typeof terminalDelivery.stage> {
  const text = JSON.stringify({
    ...result,
    ...(job !== undefined && { background_job: job }),
    ...(artifact && { scratch_artifact: artifact }),
  }).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char
      .split("")
      .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join(""),
  );
  const content = [{ type: "text" as const, text }];
  return authorize
    ? terminalDelivery.stageChecked(
        ctx,
        name,
        id,
        destination,
        content,
        authorize,
      )
    : terminalDelivery.stage(ctx, name, id, destination, content);
}

export function registerTerminalHistory(pi: ExtensionAPI): void {
  pi.on("context", async (event, ctx) => {
    const messages = await terminalDelivery.projectChecked(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (
      terminalDelivery.used(ctx) ||
      ctx.sessionManager
        .getBranch()
        .some(
          (entry) =>
            entry.type === "message" && hasLegacyTerminalOutput(entry.message),
        )
    )
      return { action: "stop" };
  });
  pi.on("session_before_compact", ({ preparation }) => {
    if (
      preparation.messagesToSummarize.some(hasLegacyTerminalOutput) ||
      preparation.turnPrefixMessages.some(hasLegacyTerminalOutput)
    )
      return { cancel: true };
  });
  pi.on("session_before_tree", ({ preparation }) => {
    if (
      preparation.userWantsSummary &&
      preparation.entriesToSummarize.some(
        (entry) =>
          entry.type === "message" && hasLegacyTerminalOutput(entry.message),
      )
    )
      return { cancel: true };
  });
}
