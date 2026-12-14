import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const Positive = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const NonNegative = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const NullablePositive = Type.Union([Positive, Type.Null()]);
const Pdf = { page: Positive, page_count: Positive, next_page: NullablePositive };
interface PdfPosition { page: number; page_count: number; next_page: number | null }

function validPdfPosition(value: PdfPosition): boolean {
	return value.page <= value.page_count &&
		value.next_page === (value.page < value.page_count ? value.page + 1 : null);
}

const Fragment = Type.Object({
	line: Positive, bytes: Positive, excerpt: Type.String({ minLength: 1 }),
	line_byte_offset: NonNegative, next_line_byte_offset: NullablePositive,
}, closed);
const TextFields = {
	offset: Positive, content: Type.String(), next: NullablePositive,
	oversized: Type.Union([Fragment, Type.Null()]),
};
const Text = Type.Union([
	Type.Object({ kind: Type.Literal("text"), ...TextFields }, closed),
	Type.Object({ kind: Type.Literal("docx_text"), ...TextFields }, closed),
	Type.Object({ kind: Type.Literal("pdf_text"), ...TextFields, ...Pdf }, closed),
]);
export type TextPage = Static<typeof Text>;
interface TextPosition { offset?: number; limit?: number; line_byte_offset?: number; page?: number }

export function parseTextPage(value: unknown, input: TextPosition): TextPage {
	if (!Value.Check(Text, value)) throw new Error("Invalid Harmony text page.");
	if (value.kind === "pdf_text") {
		if (!validPdfPosition(value) || value.page !== (input.page ?? 1)) {
			throw new Error("Harmony returned a different PDF page than requested.");
		}
	} else if (input.page !== undefined) throw new Error("Harmony returned a non-PDF result for a PDF page request.");
	const start = input.offset ?? 1;
	const count = value.content ? value.content.split("\n").length - Number(value.content.endsWith("\n")) : 0;
	const part = value.oversized;
	const next = value.offset + (part ? 1 : count);
	if ((start > 0 && value.offset !== start) || count > (input.limit ?? 2000) ||
		Buffer.byteLength(value.content, "utf8") > 8192 ||
		(value.next !== null && (!Number.isSafeInteger(next) || next <= value.offset || value.next !== next)) ||
		(!part && input.line_byte_offset !== undefined)) throw new Error("Invalid Harmony text page.");
	if (part) {
		const length = Buffer.byteLength(part.excerpt, "utf8");
		const end = part.line_byte_offset + length;
		if (value.content || part.line !== value.offset || part.line_byte_offset !== (input.line_byte_offset ?? 0) ||
			length > 8192 || end > part.bytes || part.next_line_byte_offset !== (end < part.bytes ? end : null)) {
			throw new Error("Invalid Harmony text fragment.");
		}
	}
	return value;
}

export const IMAGE_CHUNK = 45 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const ImageFields = {
	kind: Type.Literal("image"),
	revision: Type.String({ pattern: "^([a-f0-9]+:){6}[a-f0-9]+(:[a-f0-9]{64})?$" }),
	total_bytes: Type.Integer({ minimum: 1, maximum: MAX_IMAGE_BYTES }),
	byte_offset: NonNegative, next_byte_offset: NullablePositive, data: Type.String({ minLength: 1 }),
};
const Image = Type.Union([
	Type.Object({ ...ImageFields, source_mime: Type.Optional(Type.Undefined()), mime: Type.Union([
		Type.Literal("image/png"), Type.Literal("image/jpeg"), Type.Literal("image/gif"), Type.Literal("image/webp"),
	]) }, closed),
	Type.Object({ ...ImageFields, source_mime: Type.Literal("image/svg+xml"), mime: Type.Literal("image/png") }, closed),
	Type.Object({ ...ImageFields, source_mime: Type.Literal("application/pdf"), mime: Type.Literal("image/png"), ...Pdf }, closed),
]);
export type ImagePage = Static<typeof Image>;

export function parseImagePage(value: unknown, requestedPage?: number): ImagePage {
	if (!Value.Check(Image, value)) throw new Error("Invalid Harmony image page.");
	if (value.source_mime === "application/pdf") {
		if (!validPdfPosition(value) || value.page !== (requestedPage ?? 1)) {
			throw new Error("Harmony returned a different PDF page than requested.");
		}
	} else if (requestedPage !== undefined) throw new Error("Harmony returned a non-PDF image for a PDF page request.");
	return value;
}
