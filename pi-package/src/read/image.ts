import type { Content } from "../interaction/delivery.ts";
import type { JsonlSessionClient } from "../transport/session.ts";
import { IMAGE_CHUNK, parseImagePage, type ImagePage } from "./schema.ts";

function checked(page: ImagePage, offset: number, first: ImagePage): Buffer {
	const length = Math.min(IMAGE_CHUNK, first.total_bytes - offset);
	const next = offset + length;
	if (length < 1 ||
		page.source_mime !== first.source_mime || page.revision !== first.revision || page.mime !== first.mime ||
		page.total_bytes !== first.total_bytes || page.byte_offset !== offset ||
		page.next_byte_offset !== (next < page.total_bytes ? next : null) ||
		(first.source_mime === "application/pdf" &&
			(page.source_mime !== "application/pdf" || page.page_count !== first.page_count)) ||
		page.data.length !== Math.ceil(length / 3) * 4) {
		throw new Error("Invalid Harmony image page.");
	}
	const bytes = Buffer.from(page.data, "base64");
	if (bytes.length !== length || bytes.toString("base64") !== page.data) throw new Error("Invalid Harmony image data.");
	return bytes;
}

export async function assembleImage(first: ImagePage, client: Pick<JsonlSessionClient, "request">, path: string,
	signal?: AbortSignal, reviewId?: string): Promise<Extract<Content, { type: "image" }>> {
	const pieces = [checked(first, 0, first)];
	const pdfPage = first.source_mime === "application/pdf" ? first.page : undefined;
	for (let offset = first.next_byte_offset; offset !== null;) {
		const raw = reviewId === undefined
			? await client.request("read.file", {
				path, byte_offset: offset, revision: first.revision,
				...(pdfPage !== undefined && { page: pdfPage, pdf_mode: "image" }),
			}, signal)
			: await client.request("read.continue", { review_id: reviewId, offset }, signal);
		const page = parseImagePage(raw, pdfPage);
		pieces.push(checked(page, offset, first));
		offset = page.next_byte_offset;
	}
	return { type: "image", mimeType: first.mime, data: Buffer.concat(pieces, first.total_bytes).toString("base64") };
}
