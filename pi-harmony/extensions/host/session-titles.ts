import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  armAttachmentTitle,
  clearAttachmentTitle,
  takeAttachmentTitle,
} from "../../src/attachments/title-proof.ts";
import {
  physicalDestination,
  sameDestination,
} from "../../src/interaction/delivery.ts";
import {
  confirmedTitleInput,
  generateSessionTitle,
  newTitleTools,
  titleInput,
  titleObservers,
  titleToolContinuation,
  watchTitleTransport,
} from "../../src/sessions/title.ts";
import { hasHarmonyLauncherPresentation } from "../../src/tui/host/launch.ts";

function hasNameHistory(ctx: ExtensionContext): boolean {
  return ctx.sessionManager
    .getEntries()
    .some((entry) => entry.type === "session_info");
}

export function registerSessionTitles(
  pi: ExtensionAPI,
  generate = generateSessionTitle,
  observe = titleObservers,
  watch = watchTitleTransport,
): void {
  if (!hasHarmonyLauncherPresentation() || process.env.HARMONY_MCP_ONLY === "1")
    return;
  pi.on("before_provider_request", (_event, ctx) => {
    if (candidate && ctx.sessionManager === owner) candidate.marker = true;
  });
  let observers: Awaited<ReturnType<typeof observe>>;
  let fresh: string | undefined;
  let input: string | undefined;
  let candidate:
    | {
        id: string;
        prompt: string;
        safe?: () => boolean;
        seen?: boolean;
        observedTools: Set<string>;
        marker?: boolean;
        physical?: boolean;
        physicalTools: Set<string>;
        destination: NonNullable<ReturnType<typeof physicalDestination>>;
      }
    | undefined;
  let release: (() => void) | undefined;
  let owner: ExtensionContext["sessionManager"] | undefined;
  let running: AbortController | undefined;
  const invalidate = (_event?: unknown, ctx?: ExtensionContext) => {
    if (ctx) clearAttachmentTitle(ctx);
    input = undefined;
    release?.();
    release = undefined;
    if (owner) observers?.delete(owner);
    owner = undefined;
    candidate = undefined;
    running?.abort();
    running = undefined;
  };
  pi.on("session_start", async (event, ctx) => {
    invalidate(event, ctx);
    observers = await observe();
    fresh =
      ctx.mode === "tui" &&
      (event.reason === "new" || event.reason === "startup") &&
      !ctx.sessionManager.getHeader()?.parentSession &&
      !hasNameHistory(ctx) &&
      !ctx.sessionManager.getEntries().some((entry) => entry.type === "message")
        ? ctx.sessionManager.getSessionId()
        : undefined;
  });
  pi.on("session_shutdown", (event, ctx) => {
    fresh = undefined;
    invalidate(event, ctx);
  });
  pi.on("session_tree", invalidate);
  pi.on("model_select", invalidate);
  pi.on("session_info_changed", invalidate);
  pi.on("input", (event, ctx) => {
    clearAttachmentTitle(ctx);
    if (
      ctx.mode === "tui" &&
      ctx.isIdle() &&
      event.source === "interactive" &&
      fresh === ctx.sessionManager.getSessionId() &&
      !event.images?.length
    ) {
      input = titleInput(event.text) ? event.text : undefined;
      if (input) armAttachmentTitle(ctx, input);
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    let raw = input;
    input = undefined;
    if (ctx.mode !== "tui" || event.messageType !== "user") return;
    const id = ctx.sessionManager.getSessionId();
    if (fresh !== id) return;
    const attachment =
      raw === undefined
        ? undefined
        : takeAttachmentTitle(ctx, raw, event.prompt);
    // For a real attachment or a reference without prose, defer to the next
    // interactive text turn. Don't send paths, names or bytes to the title model.
    if (attachment && !attachment.prose?.trim()) return;
    fresh = undefined;
    if (attachment === null) return;
    if (attachment) raw = event.prompt;
    const prompt =
      raw === event.prompt ? titleInput(attachment?.prose ?? raw) : undefined;
    const destination = physicalDestination(ctx.model);
    if (
      !observers ||
      !prompt ||
      !destination ||
      event.images?.length ||
      hasNameHistory(ctx)
    )
      return;
    candidate = {
      id,
      prompt,
      destination,
      physicalTools: new Set(),
      observedTools: new Set(),
    };
    const next = candidate;
    // Both observers must see the entire original text, not just the title excerpt.
    // Drop our reference to the full input as soon as both have checked it.
    let checks = 0;
    const matchesFirstRequest = (payload: unknown) => {
      const matches =
        raw !== undefined && confirmedTitleInput(payload, destination.id, raw);
      if (!matches || ++checks === 2) raw = undefined;
      return matches;
    };
    release = watch(ctx.modelRegistry, id, (payload, actual, nativeTools) => {
      if (candidate !== next || next.physical === false) return;
      if (!sameDestination(actual, destination)) {
        raw = undefined;
        next.physical = false;
        return;
      }
      if (next.physical === undefined) {
        next.physical = matchesFirstRequest(payload);
      } else {
        const tools = titleToolContinuation(payload, destination.id);
        next.physical = Boolean(
          tools &&
          tools.length === nativeTools.length &&
          tools.every((id, index) => id === nativeTools[index]) &&
          newTitleTools(next.physicalTools, tools),
        );
      }
    });
    if (!release) {
      candidate = undefined;
      return;
    }
    owner = ctx.sessionManager;
    observers.set(owner, {
      markerRan: () => Boolean(next.marker),
      record(payload, permitted) {
        if (candidate !== next) return;
        // Only the first request can authorize the text. Later tool calls
        // may continue the turn, but cannot revive a rejected first request.
        if (!next.seen) {
          next.seen = true;
          if (matchesFirstRequest(payload)) next.safe = permitted;
        } else if (next.safe) {
          const tools = titleToolContinuation(payload, destination.id);
          if (!newTitleTools(next.observedTools, tools) || !permitted())
            next.safe = undefined;
        }
      },
    });
  });
  pi.on("agent_end", (event, ctx) => {
    const next = candidate;
    candidate = undefined;
    release?.();
    release = undefined;
    if (owner) observers?.delete(owner);
    owner = undefined;
    const model = ctx.model;
    const session = ctx.sessionManager;
    const leaf = session.getLeafId();
    const file = session.getSessionFile();
    const last = event.messages.at(-1);
    if (
      !next?.physical ||
      !next.safe?.() ||
      !model ||
      ctx.mode !== "tui" ||
      !file ||
      next.id !== session.getSessionId() ||
      !sameDestination(model, next.destination) ||
      hasNameHistory(ctx) ||
      last?.role !== "assistant" ||
      last.stopReason !== "stop" ||
      last.api !== model.api ||
      last.provider !== model.provider ||
      last.model !== model.id
    )
      return;
    const controller = new AbortController();
    running = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(8_000),
    ]);
    const current = () =>
      !signal.aborted &&
      running === controller &&
      Boolean(next.safe?.()) &&
      ctx.sessionManager === session &&
      session.getSessionId() === next.id &&
      session.getLeafId() === leaf &&
      session.getSessionFile() === file &&
      sameDestination(ctx.model, next.destination) &&
      !hasNameHistory(ctx);
    void generate(ctx.modelRegistry, model, next.prompt, signal, current)
      .then((title) => {
        if (!title || !current()) return;
        pi.setSessionName(title);
      })
      .catch(() => {
        // Optional title generation never blocks or fails the conversation.
      })
      .finally(() => {
        if (running === controller) running = undefined;
      });
  });
}
