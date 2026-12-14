import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Model = NonNullable<ExtensionContext["model"]>;
type Text = { type: "text"; text: string };
type Image = { type: "image"; mimeType: string; data: string };
type Content = Text | Image;
type Destination = { provider: string; id: string; api: string; baseUrl: string };
type Delivery = { token: string; callId: string; model: Destination; content: Content[] };

const pending = new WeakMap<object, Delivery>();
const restrictedHistory = new WeakSet<object>();
export const WITHHELD = "[Harmony: file content was not retained for replay.]";
const IMAGE_TOOL = "harmony_view";
const TEXT_TOOL = "harmony_read";

export function readDestination(model: ExtensionContext["model"]): Destination | undefined {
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
	if (origin === "null") throw new Error("The model endpoint cannot be verified for a restricted read.");
	return `${destination.provider}/${destination.id} (${origin})`;
}

export function hasRestrictedDelivery(ctx: ExtensionContext): boolean {
	return restrictedHistory.has(ctx.sessionManager);
}

export function clearReadDelivery(ctx: ExtensionContext): void {
	pending.delete(ctx.sessionManager);
}

type VisualMetadata = { kind: "image"; mime: string; bytes: number; source_mime?: string; page?: number; page_count?: number; next_page?: number | null };

export function transientRead(ctx: ExtensionContext, callId: string, model: Destination, content: Content[], visual?: VisualMetadata) {
	if (!sameDestination(ctx.model, model) || ctx.signal?.aborted || !ctx.sessionManager) {
		throw new Error("The destination for this file result is no longer available.");
	}
	const token = randomUUID();
	pending.set(ctx.sessionManager, { token, callId, model, content });
	// The raw result is never inserted in the session transcript or exposed as details.
	return { content: [{ type: "text" as const, text: WITHHELD }], details: { ...visual, harmony_read_delivery: token } };
}

type Transcript = { role: string; toolName?: string; toolCallId?: string; details?: unknown; content?: unknown };

function isSourceResult(msg: Transcript): boolean {
	return msg.role === "toolResult" && (msg.toolName === TEXT_TOOL || msg.toolName === IMAGE_TOOL);
}

function isDeliveryMarker(msg: Transcript): msg is Transcript & { details: { harmony_read_delivery: string } } {
	return !!msg.details && typeof msg.details === "object" && "harmony_read_delivery" in msg.details &&
		typeof msg.details.harmony_read_delivery === "string";
}

export function hasLegacyReadContent(msg: Transcript): boolean {
	if (!isSourceResult(msg) || !Array.isArray(msg.content)) return false;
	if (isDeliveryMarker(msg)) return msg.content.some(part => part.type !== "text" || part.text !== WITHHELD);
	return msg.toolName === IMAGE_TOOL ? msg.content.some(part => part.type === "image") :
		!(msg.details && typeof msg.details === "object" && "harmony_read_unreviewed" in msg.details &&
			msg.details.harmony_read_unreviewed === true) && msg.content.some(part => part.type === "text");
}

/** Project an approved result once, without writing it back to stored history. */
export function projectReadDelivery<T extends Transcript>(messages: readonly T[], ctx: ExtensionContext): T[] | undefined {
	const delivery = pending.get(ctx.sessionManager);
	let changed = false;
	const scoped = messages.map(msg => {
		if (!isSourceResult(msg)) return msg;
		if (delivery && isDeliveryMarker(msg) && msg.toolCallId === delivery.callId &&
			msg.details.harmony_read_delivery === delivery.token) {
			pending.delete(ctx.sessionManager);
			if (sameDestination(ctx.model, delivery.model) && !ctx.signal?.aborted) {
				restrictedHistory.add(ctx.sessionManager);
				changed = true;
				return { ...msg, details: undefined, content: delivery.content };
			}
		}
		if (!hasLegacyReadContent(msg)) return msg;
		changed = true;
		return { ...msg, details: undefined, content: [{ type: "text", text: WITHHELD }] };
	});
	return changed ? scoped : undefined;
}
