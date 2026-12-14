import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;
type Text = { type: "text"; text: string };
type Image = { type: "image"; mimeType: string; data: string };
export type Content = Text | Image;
export type Destination = { provider: string; id: string; api: string; baseUrl: string };
type Delivery = { token: string; callId: string; tool: string; model: Destination; content: Content[] };

export function physicalDestination(model: ExtensionContext["model"]): Destination | undefined {
	if (!model || model.api === "pi-virtual") return;
	const { provider, id, api, baseUrl } = model;
	return { provider, id, api, baseUrl };
}

export function sameDestination(model: Model | undefined, destination: Destination): boolean {
	return !!model && model.provider === destination.provider && model.id === destination.id &&
		model.api === destination.api && model.baseUrl === destination.baseUrl;
}

export function recipientLabel(destination: Destination): string {
	const origin = new URL(destination.baseUrl).origin;
	if (origin === "null") throw new Error("The model endpoint cannot be verified for a restricted result.");
	return `${destination.provider}/${destination.id} (${origin})`;
}

export type Transcript = { role: string; toolName?: string; toolCallId?: string; details?: unknown; content?: unknown };

/** Store the result only in memory and project it once to the selected endpoint. */
export function restrictedDelivery(marker: string, withheld: string, isSource: (msg: Transcript) => boolean,
	redact: (msg: Transcript) => boolean = () => false) {
	const pending = new WeakMap<object, Delivery>();
	const generations = new WeakMap<object, object>();
	const restrictedHistory = new WeakSet<object>();
	return {
		used: (ctx: ExtensionContext) => restrictedHistory.has(ctx.sessionManager),
		clear(ctx: ExtensionContext) {
			pending.delete(ctx.sessionManager);
			generations.set(ctx.sessionManager, {});
		},
		fence(ctx: ExtensionContext): () => boolean {
			const manager = ctx.sessionManager;
			const generation = generations.get(manager);
			const leaf = manager.getLeafId();
			return () => ctx.sessionManager === manager && generations.get(manager) === generation &&
				manager.getLeafId() === leaf;
		},
		stage(ctx: ExtensionContext, tool: string, callId: string, model: Destination, content: Content[], metadata = {}) {
			if (!sameDestination(ctx.model, model) || ctx.signal?.aborted || !ctx.sessionManager) {
				throw new Error("The destination for this restricted result is no longer available.");
			}
			const token = randomUUID();
			pending.set(ctx.sessionManager, { token, callId, model, tool, content });
			return { content: [{ type: "text" as const, text: withheld }], details: { ...metadata, [marker]: token } };
		},
		project<T extends Transcript>(messages: readonly T[], ctx: ExtensionContext): T[] | undefined {
			const delivery = pending.get(ctx.sessionManager);
			let changed = false;
			const scoped = messages.map(msg => {
				if (!isSource(msg)) return msg;
				if (delivery && msg.toolName === delivery.tool && msg.toolCallId === delivery.callId &&
					msg.details && typeof msg.details === "object" &&
					(msg.details as Record<string, unknown>)[marker] === delivery.token) {
					pending.delete(ctx.sessionManager);
					if (sameDestination(ctx.model, delivery.model) && !ctx.signal?.aborted) {
						restrictedHistory.add(ctx.sessionManager);
						changed = true;
						return { ...msg, details: undefined, content: delivery.content };
					}
				}
				if (!redact(msg)) return msg;
				changed = true;
				return { ...msg, details: undefined, content: [{ type: "text", text: withheld }] };
			});
			return changed ? scoped : undefined;
		},
	};
}
