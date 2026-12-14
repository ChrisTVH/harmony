import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { quotedReadField, readWithApproval } from "../src/read/approval.ts";

import { JsonlSessionClient } from "../src/transport/session.ts";
import { validPdfPage } from "../src/read/image.ts";
import { clearReadDelivery, hasLegacyReadContent, hasRestrictedDelivery, projectReadDelivery, readDestination, recipientLabel, sameDestination, transientRead } from "../src/read/delivery.ts";
import { registerVisualRead } from "../src/read/visual.ts";

const positive = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

type TextPage = {
	kind: "text" | "pdf_text" | "docx_text";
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
	return (page.kind === "text" || page.kind === "docx_text" || (page.kind === "pdf_text" && validPdfPage(page))) && positive(page.offset) && typeof page.content === "string" &&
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

function render(page: TextPage): string {
	const lines = page.content ? page.content.split(/\r?\n/u) : [];
	if (page.content.endsWith("\n")) lines.pop();
	const listing = lines.map((line, i) => `${page.offset + i}: ${visible(line)}`);
	if (page.oversized) {
		const { line, bytes, excerpt, line_byte_offset, next_line_byte_offset } = page.oversized;
		const end = line_byte_offset + Buffer.byteLength(excerpt, "utf8");
		listing.push(`${line}: [Line bytes ${line_byte_offset} to ${end - 1} of ${bytes}] ${quotedReadField(excerpt)}`);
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
	pi.on("context", (event, ctx) => {
		const messages = projectReadDelivery(event.messages, ctx);
		if (messages) return { messages };
	});
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (hasRestrictedDelivery(ctx)) return { action: "stop" };
	});
	pi.on("agent_end", (_event, ctx) => { clearReadDelivery(ctx); });
	pi.on("model_select", (_event, ctx) => { clearReadDelivery(ctx); });
	pi.on("session_tree", (_event, ctx) => { clearReadDelivery(ctx); });
	pi.on("session_shutdown", (_event, ctx) => { clearReadDelivery(ctx); });
	const stopLegacySummary = (ctx: Parameters<typeof clearReadDelivery>[0]) => {
		ctx.ui.notify("Summary blocked: this branch contains older file results without a verified recipient. Use a new session or switch branches without summarizing.", "warning");
		return { cancel: true };
	};
	pi.on("session_before_compact", ({ preparation }, ctx) => {
		if (preparation.messagesToSummarize.some(hasLegacyReadContent) ||
			preparation.turnPrefixMessages.some(hasLegacyReadContent)) return stopLegacySummary(ctx);
	});
	pi.on("session_before_tree", ({ preparation }, ctx) => {
		if (preparation.userWantsSummary && preparation.entriesToSummarize.some(
			entry => entry.type === "message" && hasLegacyReadContent(entry.message),
		)) return stopLegacySummary(ctx);
	});
	pi.registerTool({
		name: "harmony_read",
		label: "Harmony Read",
		executionMode: "sequential",
		description: "Read numbered UTF-8 text, SVG source, DOCX body text, or text from a PDF page. Negative offset counts from the end. Follow line_byte_offset to read a long line completely.",
		parameters: Type.Object({
			path: Type.String({ minLength: 1, maxLength: 4096, description: "Workspace-relative path; directories and symlinks are not read." }),
			offset: Type.Optional(Type.Integer({ minimum: -16777216, maximum: 16777216, description: "One-based line or negative offset from the end; default 1." })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Maximum lines per page; default 2000, also subject to a byte limit." })),
			line_byte_offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 16777215, description: "Text only: byte index within the positive offset line; follow the returned line continuation." })),
			page: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000, description: "PDF page number (default 1)." })),
		}, { additionalProperties: false }),
		async execute(id, params, signal, _onUpdate, ctx) {
			const client = new JsonlSessionClient(ctx.cwd, { HARMONY_TERMINAL_TRUSTED: "0" }, "Harmony read", true);
			const destination = readDestination(ctx.model);
			const assertCurrent = () => {
				if (!destination || !sameDestination(ctx.model, destination)) {
					throw new Error("The selected model changed; request the file again.");
				}
			};
			try {
				const { result, reviewId, active, remember } = await readWithApproval(client, { ...params, view: "text" }, ctx, signal,
					destination ? { label: () => recipientLabel(destination), assertCurrent, destination } : undefined);
				if (!textPage(result)) throw new Error("Invalid Harmony text page.");
				const { content: _source, ...details } = result;
				let text: string;
				if (result.kind === "pdf_text" && validPdfPage(result)) {
					if (result.page !== (params.page ?? 1)) throw new Error("Harmony returned a different PDF page than requested.");
					const body = result.content || result.oversized ? render(result) :
						"[No extractable text. A vision-capable model can inspect this page with harmony_view.]";
					const next = result.next_page !== null ? `\n[Next PDF page: ${result.next_page}]` : "";
					text = `PDF page ${result.page}/${result.page_count}\n${body}${next}`;
				} else {
					text = result.kind === "docx_text" ? `DOCX document body (text only)\n${render(result)}` : render(result);
				}
				active.throwIfAborted();
				const content = [{ type: "text" as const, text }];
				if (reviewId !== undefined) {
					assertCurrent();
					const staged = transientRead(ctx, id, destination!, content);
					remember?.();
					return staged;
				}
				return { content, details: { ...details, harmony_read_unreviewed: true } };
			} finally {
				await client.close(true);
			}
		},
	});
	registerVisualRead(pi);
}
