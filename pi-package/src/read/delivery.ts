import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restrictedDelivery, type Transcript, type Destination, type Content } from "../interaction/delivery.ts";
export { physicalDestination as readDestination, recipientLabel, sameDestination } from "../interaction/delivery.ts";

export const WITHHELD = "[Harmony: file content was not retained for replay.]";
const IMAGE_TOOL = "harmony_view";
const TEXT_TOOL = "harmony_read";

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

type VisualMetadata = { kind: "image"; mime: string; bytes: number; source_mime?: string; page?: number; page_count?: number; next_page?: number | null };

const delivery = restrictedDelivery("harmony_read_delivery", WITHHELD, isSourceResult, hasLegacyReadContent);
export const hasRestrictedDelivery = delivery.used;
export const clearReadDelivery = delivery.clear;
export const projectReadDelivery = delivery.project;

export function transientRead(ctx: ExtensionContext, callId: string, model: Destination, content: Content[], visual?: VisualMetadata) {
	return delivery.stage(ctx, visual ? IMAGE_TOOL : TEXT_TOOL, callId, model, content, visual);
}
