import { GROUP_READ_RETRY } from "../interaction/workspace-query-group.ts";
import { SCRIPT_READ } from "../codemode/policy.ts";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { realpathSync, statSync } from "node:fs";
import { request } from "../transport/request.ts";
import type { RasterInfo } from "./schema.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restrictedDelivery, type Transcript, type Destination, type Content } from "../interaction/delivery.ts";
export { physicalDestination as readDestination, recipientLabel, sameDestination } from "../interaction/delivery.ts";

import { isScratchReceipt } from "../scratch/route.ts";

export const WITHHELD = "[Harmony: file content was not retained for replay.]";
const IMAGE_TOOL = "harmony_view";
const TEXT_TOOL = "harmony_read";

function isSourceResult(msg: Transcript): boolean {
	return msg.role === "toolResult" && (msg.toolName === TEXT_TOOL || msg.toolName === IMAGE_TOOL);
}

const Marker = Type.Object({ harmony_read_delivery: Type.String() });
const Unreviewed = Type.Object({ harmony_read_unreviewed: Type.Literal(true) });
const TextPart = Type.Object({ type: Type.Literal("text"), text: Type.String() });
const MissingRead = Type.Object({
	type: Type.Literal("text"),
	text: Type.Literal("Tool harmony_read not found"),
}, { additionalProperties: false });
const EmptyDetails = Type.Object({}, { additionalProperties: false });
const TextTag = Type.Object({ type: Type.Literal("text") });
const ImageTag = Type.Object({ type: Type.Literal("image") });

const Diagnostic = Type.Object({
	harmony_read_diagnostic: Type.Union([
		Type.Literal("denied"), Type.Literal("approval_required"), Type.Literal("group_review"), Type.Literal("declined"), Type.Literal("failed"),
		Type.Literal("raster_unavailable"), Type.Literal("document_decoder_unavailable"),
		Type.Literal("image_timeout"), Type.Literal("document_timeout"), Type.Literal("image_output_limit"),
		Type.Literal("pdf_unavailable"), Type.Literal("pdf_timeout"), Type.Literal("pdf_output_limit"),
	]),
}, { additionalProperties: false });

const diagnostics: Record<Static<typeof Diagnostic>["harmony_read_diagnostic"], string> = {
	denied: "File access was denied by the local policy.",
	approval_required: "File access requires an interactive operator approval.",
	group_review: GROUP_READ_RETRY,
	declined: "File read declined. No content was returned.",
	failed: "Harmony could not complete the file read. No content was returned.",
	raster_unavailable: "Raster preparation requires Bubblewrap and ImageMagick 7. No content was returned.",
	document_decoder_unavailable: "Legacy document extraction requires Bubblewrap and the appropriate catdoc or 7-Zip utility. No content was returned.",
	image_timeout: "Image preparation timed out. No content was returned.",
	pdf_unavailable: "PDF extraction requires Bubblewrap and Poppler. No content was returned.",
	pdf_timeout: "PDF processing timed out. No content was returned.",
	pdf_output_limit: "PDF text or images exceeded the output limit. No content was returned.",
	document_timeout: "Legacy document extraction timed out. No content was returned.",
	image_output_limit: "The prepared image exceeded the output limit. Try standard detail or a smaller source. No content was returned.",
};

const backendDiagnostics = [
	"raster_unavailable", "document_decoder_unavailable", "image_timeout", "document_timeout", "image_output_limit",
	"pdf_unavailable", "pdf_timeout", "pdf_output_limit",
] as const;

interface SafeReadError {
	content: { type: "text"; text: string }[];
	details: Static<typeof Diagnostic>;
}
export function sanitizeReadError(event: Transcript): SafeReadError | undefined {
	if ((!isSourceResult(event) && event.toolName !== SCRIPT_READ) || event.isError !== true) return;
	const part: unknown = Array.isArray(event.content) && event.content.length === 1 ? event.content[0] : undefined;
	const text = Value.Check(TextPart, part) ? part.text : undefined;
	let code: Static<typeof Diagnostic>["harmony_read_diagnostic"] = "failed";
	if (text === "permission_denied: Operation blocked by the local permission policy.") code = "denied";
	else if (text === GROUP_READ_RETRY) code = "group_review";
	else if (text === diagnostics.declined) code = "declined";
	else if (text === "permission_required: This operation has no approval channel under the configured policy." ||
		text === "permission_required: This read requires explicit operator approval.") code = "approval_required";
	else {
		const known = backendDiagnostics.find(key => text?.startsWith(key + ": "));
		if (known) code = known;
	}
	return { content: [{ type: "text" as const, text: diagnostics[code] }], details: { harmony_read_diagnostic: code } };
}

export function hasLegacyReadContent(msg: Transcript): boolean {
	if (!isSourceResult(msg) || !Array.isArray(msg.content) || isScratchReceipt(msg)) return false;
	if (msg.toolName === TEXT_TOOL && msg.isError === true && msg.content.length === 1 &&
		Value.Check(EmptyDetails, msg.details) && Value.Check(MissingRead, msg.content[0])) return false;
	if (msg.isError === true && Value.Check(Diagnostic, msg.details) && msg.content.length === 1) {
		const part: unknown = msg.content[0];
		if (Value.Check(TextPart, part) && part.text === diagnostics[msg.details.harmony_read_diagnostic]) return false;
		// A malformed diagnostic is never a receipt, even if no image block is present.
		return true;
	}
	if (Value.Check(Marker, msg.details)) {
		return msg.content.some((part: unknown) => !Value.Check(TextPart, part) || part.text !== WITHHELD);
	}
	return msg.toolName === IMAGE_TOOL ? msg.content.some((part: unknown) => Value.Check(ImageTag, part)) :
		!Value.Check(Unreviewed, msg.details) && msg.content.some((part: unknown) => Value.Check(TextTag, part));
}

interface ImageMetadata { image_index?: number; raster?: RasterInfo; kind: "image"; mime: string; bytes: number; source_mime?: string; page?: number; page_count?: number; next_page?: number | null }

type VisualMetadata = ImageMetadata | { kind: "document_images"; format: string; count: number };

const delivery = restrictedDelivery("harmony_read_delivery", WITHHELD, isSourceResult, hasLegacyReadContent);
export const hasRestrictedDelivery = delivery.used;
export const clearReadDelivery = delivery.clear;
export const readDeliveryFence = delivery.fence;
export const projectReadDelivery = delivery.projectChecked;

interface ReadDeliveryScope { path: string; reviewed: boolean }

const PolicyChecked = Type.Object({ checked: Type.Literal(true) }, { additionalProperties: false });

export function readAuthority(ctx: ExtensionContext): () => void {
	const cwd = ctx.cwd;
	const canonical = realpathSync(cwd);
	const identity = statSync(canonical, { bigint: true });
	const env = ["HARMONY_BIN", "HARMONY_PERMISSION_RULES", "HARMONY_READ_ROOT", "HOME"].map(
		key => [key, process.env[key]] as const);
	return () => {
		const current = statSync(canonical, { bigint: true });
		if (ctx.cwd !== cwd || realpathSync(cwd) !== canonical ||
			current.ino !== identity.ino || current.dev !== identity.dev ||
			env.some(([key, value]) => process.env[key] !== value)) {
			throw new Error("The file delivery scope changed; request the file again.");
		}
	};
}

export function transientRead(ctx: ExtensionContext, callId: string, model: Destination, content: Content[],
	scope: ReadDeliveryScope, assertAuthority: () => void, visual?: VisualMetadata): ReturnType<typeof delivery.stageChecked> {
	const { path, reviewed } = scope;
	const view = visual ? "image" : "text";
	return delivery.stageChecked(ctx, visual ? IMAGE_TOOL : TEXT_TOOL, callId, model, content, async () => {
		assertAuthority();
		const checked = await request("read.check_delivery", ctx.cwd, ctx.signal, { params: { path, view, reviewed } });
		assertAuthority();
		if (!Value.Check(PolicyChecked, checked)) throw new Error("The file delivery policy could not be verified.");
	}, visual);
}
