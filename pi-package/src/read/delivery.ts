import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restrictedDelivery, type Transcript, type Destination, type Content } from "../interaction/delivery.ts";
export { physicalDestination as readDestination, recipientLabel, sameDestination } from "../interaction/delivery.ts";

export const WITHHELD = "[Harmony: file content was not retained for replay.]";
const IMAGE_TOOL = "harmony_view";
const TEXT_TOOL = "harmony_read";

function isSourceResult(msg: Transcript): boolean {
	return msg.role === "toolResult" && (msg.toolName === TEXT_TOOL || msg.toolName === IMAGE_TOOL);
}

const Marker = Type.Object({ harmony_read_delivery: Type.String() });
const Unreviewed = Type.Object({ harmony_read_unreviewed: Type.Literal(true) });
const TextPart = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const TextTag = Type.Object({ type: Type.Literal("text") });
const ImageTag = Type.Object({ type: Type.Literal("image") });

export function hasLegacyReadContent(msg: Transcript): boolean {
	if (!isSourceResult(msg) || !Array.isArray(msg.content)) return false;
	if (Value.Check(Marker, msg.details)) {
		return msg.content.some((part: unknown) => !Value.Check(TextPart, part) || part.text !== WITHHELD);
	}
	return msg.toolName === IMAGE_TOOL ? msg.content.some((part: unknown) => Value.Check(ImageTag, part)) :
		!Value.Check(Unreviewed, msg.details) && msg.content.some((part: unknown) => Value.Check(TextTag, part));
}

interface VisualMetadata { kind: "image"; mime: string; bytes: number; source_mime?: string; page?: number; page_count?: number; next_page?: number | null }

const delivery = restrictedDelivery("harmony_read_delivery", WITHHELD, isSourceResult, hasLegacyReadContent);
export const hasRestrictedDelivery = delivery.used;
export const clearReadDelivery = delivery.clear;
export const readDeliveryFence = delivery.fence;
export const projectReadDelivery = delivery.project;

export function transientRead(ctx: ExtensionContext, callId: string, model: Destination, content: Content[], visual?: VisualMetadata): ReturnType<typeof delivery.stage> {
	return delivery.stage(ctx, visual ? IMAGE_TOOL : TEXT_TOOL, callId, model, content, visual);
}
