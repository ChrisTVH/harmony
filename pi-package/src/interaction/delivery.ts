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
interface Text { type: "text"; text: string }
interface Image { type: "image"; mimeType: string; data: string }
export type Content = Text | Image;
export type Destination = Static<typeof Identity>;
interface Delivery { token: string; callId: string; tool: string; model: Destination; content: Content[] }
interface DeliveryContext {
	sessionManager: Pick<ExtensionContext["sessionManager"], "getLeafId">;
	model?: unknown;
	signal?: AbortSignal;
}
interface Receipt { content: Text[]; details: Record<string, unknown> }
interface RestrictedDelivery {
	used(ctx: DeliveryContext): boolean;
	clear(ctx: DeliveryContext): void;
	fence(ctx: DeliveryContext): () => boolean;
	stage(ctx: DeliveryContext, tool: string, callId: string, model: Destination, content: Content[], metadata?: object): Receipt;
	project<T extends Transcript>(messages: readonly T[], ctx: DeliveryContext): T[] | undefined;
}

export function modelIdentity(model: unknown): Destination | undefined {
	if (!Value.Check(Identity, model)) return;
	const { provider, id, api, baseUrl } = model;
	return { provider, id, api, baseUrl };
}

function endpointOrigin(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password) return parsed.origin;
	} catch {}
}

export function physicalDestination(model: unknown): Destination | undefined {
	const identity = modelIdentity(model);
	if (identity && identity.api !== "pi-virtual" && endpointOrigin(identity.baseUrl)) return identity;
}

export function sameDestination(model: unknown, destination: Destination): boolean {
	const identity = modelIdentity(model);
	return identity !== undefined && identity.provider === destination.provider && identity.id === destination.id &&
		identity.api === destination.api && identity.baseUrl === destination.baseUrl;
}

// Keep route identifiers stable for this run without exposing secret URL segments.
const recipientKey = randomBytes(32);

export function recipientLabel(destination: Destination): string {
	const origin = endpointOrigin(destination.baseUrl);
	if (!origin) throw new Error("The model endpoint cannot be verified for a restricted result.");
	const route = createHmac("sha256", recipientKey).update(JSON.stringify([destination.api, destination.baseUrl]))
		.digest("hex").slice(0, 16);
	return `${destination.provider}/${destination.id} (${origin}, route ${route})`;
}

export interface Transcript { role: string; isError?: boolean; toolName?: string; toolCallId?: string; details?: unknown; content?: unknown }

export function restrictedDelivery(marker: string, withheld: string, isSource: (msg: Transcript) => boolean,
	redact: (msg: Transcript) => boolean = () => false): RestrictedDelivery {
	const Marker = Type.Object({ [marker]: Type.String() });
	const pending = new WeakMap<object, Delivery>();
	const generations = new WeakMap<object, object>();
	const restrictedHistory = new WeakSet<object>();
	return {
		used: ctx => restrictedHistory.has(ctx.sessionManager),
		clear(ctx) {
			pending.delete(ctx.sessionManager);
			generations.set(ctx.sessionManager, {});
		},
		fence(ctx) {
			const manager = ctx.sessionManager;
			const generation = generations.get(manager);
			const leaf = manager.getLeafId();
			return () => ctx.sessionManager === manager && generations.get(manager) === generation &&
				manager.getLeafId() === leaf;
		},
		stage(ctx, tool, callId, model, content, metadata = {}) {
			if (!physicalDestination(model) || !sameDestination(ctx.model, model) || ctx.signal?.aborted || !ctx.sessionManager) {
				throw new Error("The destination for this restricted result is no longer available.");
			}
			const token = randomUUID();
			pending.set(ctx.sessionManager, { token, callId, tool, model, content });
			return { content: [{ type: "text", text: withheld }], details: { ...metadata, [marker]: token } };
		},
		project<T extends Transcript>(messages: readonly T[], ctx: DeliveryContext): T[] | undefined {
			const delivery = pending.get(ctx.sessionManager);
			let consumed = false;
			let changed = false;
			const scoped = messages.map(msg => {
				if (!isSource(msg)) return msg;
				if (delivery && msg.toolName === delivery.tool && msg.toolCallId === delivery.callId) {
					const approved = !consumed && Value.Check(Marker, msg.details) &&
						Object.hasOwn(msg.details, marker) && msg.details[marker] === delivery.token &&
						sameDestination(ctx.model, delivery.model) && !ctx.signal?.aborted;
					consumed = true;
					pending.delete(ctx.sessionManager);
					changed = true;
					if (approved) {
						restrictedHistory.add(ctx.sessionManager);
						return { ...msg, details: undefined, content: delivery.content };
					}
					return { ...msg, details: undefined, content: [{ type: "text", text: withheld }] };
				}
				if (!redact(msg)) return msg;
				changed = true;
				return { ...msg, details: undefined, content: [{ type: "text", text: withheld }] };
			});
			return changed ? scoped : undefined;
		},
	};
}
