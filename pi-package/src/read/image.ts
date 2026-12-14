import type { JsonlSessionClient } from "../transport/session.ts";

const MAX_IMAGE = 2 * 1024 * 1024;
const CHUNK = 45 * 1024;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

type ImagePage = {
	kind: "image";
	mime: string;
	source_mime?: "image/svg+xml" | "application/pdf";
	page?: number;
	page_count?: number;
	next_page?: number | null;
	revision: string;
	total_bytes: number;
	byte_offset: number;
	next_byte_offset: number | null;
	data: string;
};

export function isImage(value: unknown): value is ImagePage {
	return !!value && typeof value === "object" && "kind" in value && value.kind === "image";
}

export function validPdfPage(page: unknown): page is { page: number; page_count: number; next_page: number | null } {
	if (!page || typeof page !== "object") return false;
	const { page: number, page_count: count, next_page: next } = page as ImagePage;
	return typeof number === "number" && Number.isSafeInteger(number) && number > 0 &&
		typeof count === "number" && Number.isSafeInteger(count) && count >= number &&
		next === (number < count ? number + 1 : null);
}

function checked(page: ImagePage, offset: number, first: ImagePage): Buffer {
	const length = Math.min(CHUNK, first.total_bytes - offset);
	const next = offset + length;
	if (page.kind !== "image" || !IMAGE_MIMES.has(page.mime) ||
		typeof page.revision !== "string" || !/^(?:[a-f0-9]+:){6}[a-f0-9]+(?::[a-f0-9]{64})?$/u.test(page.revision) ||
		(page.source_mime !== undefined && (!["image/svg+xml", "application/pdf"].includes(page.source_mime) || page.mime !== "image/png")) ||
		(page.source_mime === "application/pdf" && !validPdfPage(page)) ||
		page.page !== first.page || page.page_count !== first.page_count || page.next_page !== first.next_page ||
		page.source_mime !== first.source_mime || page.revision !== first.revision || page.mime !== first.mime || page.total_bytes !== first.total_bytes ||
		!Number.isSafeInteger(page.total_bytes) || page.total_bytes < 1 || page.total_bytes > MAX_IMAGE ||
		page.byte_offset !== offset || page.next_byte_offset !== (next < page.total_bytes ? next : null) ||
		typeof page.data !== "string" || page.data.length !== Math.ceil(length / 3) * 4) {
		throw new Error("Invalid Harmony image page.");
	}
	const bytes = Buffer.from(page.data, "base64");
	if (bytes.length !== length || bytes.toString("base64") !== page.data) throw new Error("Invalid Harmony image data.");
	return bytes;
}

export async function assembleImage(
	first: ImagePage, client: JsonlSessionClient, path: string, signal?: AbortSignal, reviewId?: string,
) {
	const pieces = [checked(first, 0, first)];
	for (let offset = first.next_byte_offset; offset !== null;) {
		const page = reviewId === undefined
			? await client.request("read.file", {
				path, byte_offset: offset, revision: first.revision,
				...(first.source_mime === "application/pdf" && { page: first.page, pdf_mode: "image" }),
			}, signal)
			: await client.request("read.continue", { review_id: reviewId, offset }, signal);
		if (!isImage(page)) throw new Error("Invalid Harmony image continuation.");
		pieces.push(checked(page, offset, first));
		offset = page.next_byte_offset;
	}
	return {
		type: "image" as const,
		mimeType: first.mime,
		data: Buffer.concat(pieces, first.total_bytes).toString("base64"),
	};
}
