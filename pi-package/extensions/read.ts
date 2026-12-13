import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { JsonlSessionClient } from "../src/jsonl-session.ts";
import { assembleImage, isImage, validPdfPage } from "../src/read/image.ts";

const positive = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

type TextPage = {
	kind: "text" | "pdf_text";
	offset: number;
	content: string;
	next: number | null;
	oversized: {
		line: number;
		bytes: number;
		excerpt: string;
		line_byte_offset: number;
		next_line_byte_offset: number | null;
	} | null;
};

function textPage(value: unknown): value is TextPage {
	if (!value || typeof value !== "object") return false;
	const page = value as TextPage;
	return (page.kind === "text" || (page.kind === "pdf_text" && validPdfPage(page))) && positive(page.offset) && typeof page.content === "string" &&
		(page.next === null || (positive(page.next) && page.next > page.offset)) &&
		(page.oversized === null || validFragment(page.oversized, page.offset));
}

function validFragment(fragment: TextPage["oversized"], offset: number): boolean {
	if (!fragment || fragment.line !== offset || !positive(fragment.bytes) ||
		!Number.isSafeInteger(fragment.line_byte_offset) || fragment.line_byte_offset < 0 ||
		typeof fragment.excerpt !== "string" || !fragment.excerpt) return false;
	const end = fragment.line_byte_offset + Buffer.byteLength(fragment.excerpt, "utf8");
	return end <= fragment.bytes &&
		fragment.next_line_byte_offset === (end < fragment.bytes ? end : null);
}

function visible(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		(char === "\n" || char === "\t") ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

function quoteFragment(value: string): string {
	return JSON.stringify(value).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

function render(page: TextPage): string {
	const lines = page.content ? page.content.split(/\r?\n/u) : [];
	if (page.content.endsWith("\n")) lines.pop();
	const listing = lines.map((line, i) => `${page.offset + i}: ${visible(line)}`);
	if (page.oversized) {
		const { line, bytes, excerpt, line_byte_offset, next_line_byte_offset } = page.oversized;
		const end = line_byte_offset + Buffer.byteLength(excerpt, "utf8");
		listing.push(`${line}: [Line bytes ${line_byte_offset} to ${end - 1} of ${bytes}] ${quoteFragment(excerpt)}`);
		if (next_line_byte_offset !== null) {
			listing.push(`[Continue this line with offset: ${line}, line_byte_offset: ${next_line_byte_offset}]`);
			return listing.join("\n");
		}
	}
	if (page.next !== null) listing.push(`[Continue reading with offset: ${page.next}]`);
	return listing.join("\n") || "[Empty file]";
}

export default function (pi: ExtensionAPI) {
	if (process.platform !== "linux") return;
	pi.registerTool({
		name: "harmony_read",
		label: "Harmony Read",
		description: "Read UTF-8 text or attach a PNG, JPEG, GIF or WebP from the current workspace. Text has reference line numbers and a continuation offset; negative offset counts from the end. Follow line_byte_offset to read a long line completely. SVG files render locally to PNG; set offset or limit to read their XML source. Omit offset and limit for other images. PDFs return one page of text by default; use pdf_mode=image for scans, layout, and graphics.",
		parameters: Type.Object({
			path: Type.String({ minLength: 1, maxLength: 4096, description: "Workspace-relative path; directories and symlinks are not read." }),
			offset: Type.Optional(Type.Integer({ minimum: -16777216, maximum: 16777216, description: "One-based line or negative offset from the end; default 1." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Maximum lines per page; default 2000, also subject to a byte limit." })),
			line_byte_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 16777215, description: "Text only: byte index within the positive offset line; follow the returned line continuation." })),
			page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: "PDF page number (default 1)." })),
			pdf_mode: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("image")], {
				description: "PDF only: extract text (default) or render the requested page as PNG.",
			})),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const client = new JsonlSessionClient(ctx.cwd, { HARMONY_TERMINAL_TRUSTED: "0" }, "Harmony read", true);
			const deadline = AbortSignal.timeout(15_000);
			const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
			try {
				const result = await client.request("read.file", params, active);
				if (isImage(result)) {
					if (ctx.model && !ctx.model.input.includes("image")) {
						throw new Error("The selected model does not accept image input.");
					}
					const image = await assembleImage(result, client, params.path, active);
					const pdf = result.source_mime === "application/pdf" && validPdfPage(result);
					const title = pdf ? `Rendered PDF page ${result.page}/${result.page_count} as PNG.` :
						result.source_mime ? "Rendered SVG as PNG." : `Read image (${image.mimeType}).`;
					return {
						content: [{ type: "text" as const, text: title }, image],
						details: { kind: "image", mime: image.mimeType, bytes: result.total_bytes, ...(result.source_mime ? { source_mime: result.source_mime } : {}), ...(pdf ? { page: result.page, page_count: result.page_count, next_page: result.next_page } : {}) },
					};
				}
				if (!textPage(result)) throw new Error("Invalid Harmony text page.");
				const { content: _source, ...details } = result;
				if (result.kind === "pdf_text" && validPdfPage(result)) {
					const body = result.content || result.oversized ? render(result) :
						"[No extractable text. Use pdf_mode: image to inspect this page.]";
					const next = result.next_page !== null ? `\n[Next PDF page: ${result.next_page}]` : "";
					return { content: [{ type: "text" as const, text: `PDF page ${result.page}/${result.page_count}\n${body}${next}` }], details };
				}
				return { content: [{ type: "text" as const, text: render(result) }], details };
			} finally {
				await client.close(true);
			}
		},
	});
}
