import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sameDestination, type Destination } from "../interaction/delivery.ts";
import { replaceMethod } from "../tui/host/presentation-binding.ts";

// Verified Pi 1.10 transports that invoke onPayload with the effective
// physical model after authentication and before sending the body.
const supported = new Set([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
]);

export const attachmentTransportSupported = (
  destination: Destination,
): boolean => supported.has(destination.api);

export function bindAttachmentTransport(
  registry: ExtensionContext["modelRegistry"],
  session: string,
  marker: string,
  destination: Destination,
  current: () => void,
  tool?: { callId: string; name: string },
): (() => void) | undefined {
  if (!attachmentTransportSupported(destination)) return;
  try {
    const runtime = Reflect.get(registry, "runtime") as
      Pick<typeof registry, "streamSimple"> | undefined;
    if (!runtime || typeof runtime.streamSimple !== "function") return;
    const original = runtime.streamSimple;
    let started = false;
    let payloadClaimed = false;
    const wrap: typeof original = function (
      this: typeof runtime,
      model,
      context,
      options,
    ) {
      const belongs = (part: { type: string; text?: string }) =>
        part.type === "text" && part.text === marker;
      const matches = (message: (typeof context.messages)[number]): boolean =>
        tool === undefined
          ? message.role === "user"
          : message.role === "toolResult" &&
            message.toolCallId === tool.callId &&
            message.toolName === tool.name;
      const index = context.messages.findIndex(
        (message) =>
          matches(message) &&
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === "text" && belongs(part)),
      );
      if (index < 0) {
        if (!started)
          throw new Error(
            "The pending attachment was removed from its approved prompt.",
          );
        return original.call(this, model, context, options);
      }
      const subject = context.messages[index];
      if (
        !subject ||
        (subject.role !== "user" && subject.role !== "toolResult") ||
        !Array.isArray(subject.content) ||
        options?.sessionId !== session ||
        !options.onPayload ||
        started ||
        !sameDestination(model, destination)
      ) {
        throw new Error(
          "The attachment request does not match its approved model or turn.",
        );
      }
      current();
      started = true;
      const native = options.onPayload;
      const messages = [...context.messages];
      messages[index] = {
        ...subject,
        content: subject.content.filter(
          (part) => part.type !== "text" || !belongs(part),
        ),
      };
      return original.call(
        this,
        model,
        { ...context, messages },
        {
          ...options,
          cacheRetention: "none",
          disableContinuation: true,
          maxRetries: 0,
          async onPayload(payload, actual) {
            current();
            if (payloadClaimed || !sameDestination(actual, destination)) {
              throw new Error(
                "The authenticated recipient changed. No attachments were sent.",
              );
            }
            // Claim before invoking an asynchronous hook: cancellation, failure or a
            // second callback must never reuse the approval for this payload.
            payloadClaimed = true;
            const result = await native(payload, actual);
            current();
            if (!sameDestination(actual, destination))
              throw new Error("The attachment recipient changed.");
            return result;
          },
        },
      );
    };
    return replaceMethod(runtime, "streamSimple", wrap);
  } catch {
    return undefined;
  }
}
