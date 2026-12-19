import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Identity = Type.Object({
  provider: Type.String({ minLength: 1 }),
  id: Type.String({ minLength: 1 }),
  api: Type.String({ minLength: 1 }),
  baseUrl: Type.String(),
});
interface Text {
  type: "text";
  text: string;
}
interface Image {
  type: "image";
  mimeType: string;
  data: string;
}
export type Content = Text | Image;
export type Destination = Static<typeof Identity>;
interface Delivery {
  token: string;
  callId: string;
  tool: string;
  model: Destination;
  content: Content[];
  authorize?: () => Promise<void>;
  onProjected?: () => void;
  onDiscarded?: () => void;
}
interface StageOptions {
  metadata?: object;
  authorize?: () => Promise<void>;
  onProjected?: () => void;
  onDiscarded?: () => void;
}
interface DeliveryContext {
  sessionManager: Pick<ExtensionContext["sessionManager"], "getLeafId">;
  model?: unknown;
  signal?: AbortSignal;
}
interface Receipt {
  content: Text[];
  details: Record<string, unknown>;
}
interface RestrictedDelivery {
  used(ctx: DeliveryContext): boolean;
  clear(ctx: DeliveryContext): void;
  fence(ctx: DeliveryContext): () => boolean;
  stage(
    ctx: DeliveryContext,
    tool: string,
    callId: string,
    model: Destination,
    content: Content[],
    metadata?: object,
  ): Receipt;
  stageChecked(
    ctx: DeliveryContext,
    tool: string,
    callId: string,
    model: Destination,
    content: Content[],
    authorize: () => Promise<void>,
    metadata?: object,
    onProjected?: () => void,
    onDiscarded?: () => void,
  ): Receipt;
  project<T extends Transcript>(
    messages: readonly T[],
    ctx: DeliveryContext,
  ): T[] | undefined;
  projectChecked<T extends Transcript>(
    messages: readonly T[],
    ctx: DeliveryContext,
  ): Promise<T[] | undefined>;
}

export function modelIdentity(model: unknown): Destination | undefined {
  if (!Value.Check(Identity, model)) return;
  const { provider, id, api, baseUrl } = model;
  return { provider, id, api, baseUrl };
}

function endpointOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      !parsed.username &&
      !parsed.password
    )
      return parsed.origin;
  } catch {
    /* Invalid URLs do not have a recipient origin. */
  }
}

export function physicalDestination(model: unknown): Destination | undefined {
  const identity = modelIdentity(model);
  if (
    identity &&
    identity.api !== "pi-virtual" &&
    endpointOrigin(identity.baseUrl)
  )
    return identity;
}

export function sameDestination(
  model: unknown,
  destination: Destination,
): boolean {
  const identity = modelIdentity(model);
  return (
    identity !== undefined &&
    identity.provider === destination.provider &&
    identity.id === destination.id &&
    identity.api === destination.api &&
    identity.baseUrl === destination.baseUrl
  );
}

// Keep route identifiers stable for this run without exposing secret URL segments.
const recipientKey = randomBytes(32);

export function recipientLabel(destination: Destination): string {
  const origin = endpointOrigin(destination.baseUrl);
  if (!origin)
    throw new Error(
      "The model endpoint cannot be verified for a restricted result.",
    );
  const route = createHmac("sha256", recipientKey)
    .update(JSON.stringify([destination.api, destination.baseUrl]))
    .digest("hex")
    .slice(0, 16);
  return `${destination.provider}/${destination.id} (${origin}, route ${route})`;
}

export interface Transcript {
  role: string;
  isError?: boolean;
  toolName?: string;
  toolCallId?: string;
  details?: unknown;
  content?: unknown;
}

export function restrictedDelivery(
  marker: string,
  withheld: string,
  isSource: (msg: Transcript) => boolean,
  redact: (msg: Transcript) => boolean = () => false,
): RestrictedDelivery {
  const Marker = Type.Object({
    [marker]: Type.String({
      pattern:
        "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(?![\\s\\S])",
    }),
  });
  const pending = new WeakMap<object, Delivery>();
  const generations = new WeakMap<object, object>();
  const restrictedHistory = new WeakSet<object>();
  function discard(manager: object): void {
    const delivery = pending.get(manager);
    pending.delete(manager);
    delivery?.onDiscarded?.();
  }
  function stage(
    ctx: DeliveryContext,
    tool: string,
    callId: string,
    model: Destination,
    content: Content[],
    { metadata, authorize, onProjected, onDiscarded }: StageOptions,
  ): Receipt {
    if (
      !physicalDestination(model) ||
      !sameDestination(ctx.model, model) ||
      ctx.signal?.aborted ||
      !ctx.sessionManager
    ) {
      throw new Error(
        "The destination for this restricted result is no longer available.",
      );
    }
    const token = randomUUID();
    discard(ctx.sessionManager);
    pending.set(ctx.sessionManager, {
      token,
      callId,
      tool,
      model,
      content,
      authorize,
      onProjected,
      onDiscarded,
    });
    return {
      content: [{ type: "text", text: withheld }],
      details: { ...metadata, [marker]: token },
    };
  }

  function receiptMatches(
    message: Transcript,
    ctx: DeliveryContext,
    delivery: Delivery,
  ): boolean {
    return (
      message.toolName === delivery.tool &&
      message.toolCallId === delivery.callId &&
      Value.Check(Marker, message.details) &&
      Object.hasOwn(message.details, marker) &&
      message.details[marker] === delivery.token &&
      sameDestination(ctx.model, delivery.model) &&
      !ctx.signal?.aborted
    );
  }

  function fence(ctx: DeliveryContext): () => boolean {
    const manager = ctx.sessionManager;
    const generation = generations.get(manager);
    const leaf = manager.getLeafId();
    return () =>
      ctx.sessionManager === manager &&
      generations.get(manager) === generation &&
      manager.getLeafId() === leaf;
  }

  return {
    used: (ctx) => restrictedHistory.has(ctx.sessionManager),
    clear(ctx) {
      discard(ctx.sessionManager);
      generations.set(ctx.sessionManager, {});
    },
    fence,
    stage: (ctx, tool, callId, model, content, metadata) =>
      stage(ctx, tool, callId, model, content, { metadata }),
    stageChecked: (
      ctx,
      tool,
      callId,
      model,
      content,
      authorize,
      metadata,
      onProjected,
      onDiscarded,
    ) =>
      stage(ctx, tool, callId, model, content, {
        authorize,
        metadata,
        onProjected,
        onDiscarded,
      }),
    project: (messages, ctx) =>
      project(messages, ctx, pending.get(ctx.sessionManager)),
    async projectChecked(messages, ctx) {
      const manager = ctx.sessionManager;
      const delivery = pending.get(manager);
      if (
        !delivery?.authorize ||
        !messages.some(
          (msg) => isSource(msg) && receiptMatches(msg, ctx, delivery),
        )
      ) {
        return project(messages, ctx, delivery);
      }
      const current = fence(ctx);
      let approved = false;
      try {
        await delivery.authorize();
        approved = current();
      } catch {
        // Keep the durable receipt redacted when the authority is gone or unverifiable.
      }
      if (pending.get(manager) !== delivery)
        return project(messages, ctx, undefined);
      if (!approved) {
        discard(manager);
        return project(messages, ctx, undefined);
      }
      return project(messages, ctx, delivery, true);
    },
  };

  function project<T extends Transcript>(
    messages: readonly T[],
    ctx: DeliveryContext,
    delivery: Delivery | undefined,
    checked = false,
  ): T[] | undefined {
    let consumed = false;
    let changed = false;
    const scoped = messages.map((msg) => {
      if (!isSource(msg)) return msg;
      if (
        delivery &&
        msg.toolName === delivery.tool &&
        msg.toolCallId === delivery.callId
      ) {
        // Model providers may reuse a tool call ID in a resumed conversation.
        // A prior receipt can neither disclose nor consume the new nonce.
        if (
          Value.Check(Marker, msg.details) &&
          Object.hasOwn(msg.details, marker) &&
          msg.details[marker] !== delivery.token
        ) {
          changed = true;
          return {
            ...msg,
            details: undefined,
            content: [{ type: "text", text: withheld }],
          };
        }
        const approved =
          !consumed &&
          (!delivery.authorize || checked) &&
          receiptMatches(msg, ctx, delivery);
        if (!consumed && pending.get(ctx.sessionManager) === delivery) {
          if (approved) pending.delete(ctx.sessionManager);
          else discard(ctx.sessionManager);
        }
        consumed = true;
        changed = true;
        if (approved) {
          restrictedHistory.add(ctx.sessionManager);
          delivery.onProjected?.();
          return { ...msg, details: undefined, content: delivery.content };
        }
        return {
          ...msg,
          details: undefined,
          content: [{ type: "text", text: withheld }],
        };
      }
      if (!redact(msg)) return msg;
      changed = true;
      return {
        ...msg,
        details: undefined,
        content: [{ type: "text", text: withheld }],
      };
    });
    return changed ? scoped : undefined;
  }
}
