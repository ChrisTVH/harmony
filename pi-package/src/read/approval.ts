import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { HarmonyError } from "../transport/request.ts";
import type { JsonlSessionClient } from "../transport/session.ts";
import { reviewPages } from "../interaction/review.ts";

type ReadRequest = {
	path: string; view: "text" | "image"; page?: number;
	offset?: number; limit?: number; line_byte_offset?: number;
};

type Review = {
	review_id: string; path: string; workspace: string; view: "text" | "image"; offset: number; limit: number;
	line_byte_offset: number | null; page: number | null;
};

type ReadRecipient = { label: () => string; assertCurrent: () => void };

export function quotedReadField(value: string): string {
	return JSON.stringify(value).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

function exactReview(value: unknown, input: ReadRequest, cwd: string): Review {
	if (!value || typeof value !== "object") throw new Error("Invalid exact file review.");
	const result = value as Review;
	const expected = input.path.split("/").filter(part => !!part && part !== ".").join("/");
	if (typeof result.review_id !== "string" || !/^[0-9a-f]+-[0-9a-f]+-[0-9]+$/u.test(result.review_id) ||
		result.path !== expected || result.workspace !== realpathSync(cwd) || result.view !== input.view ||
		result.offset !== (input.offset ?? 1) || result.limit !== (input.limit ?? 2_000) ||
		result.line_byte_offset !== (input.line_byte_offset ?? null) || result.page !== (input.page ?? null)) {
		throw new Error("The file review did not match the requested read.");
	}
	return result;
}

function timedRead(signal?: AbortSignal): AbortSignal {
	const deadline = AbortSignal.timeout(15_000);
	return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** The host, not the model, may approve an exact pending read. */
export async function readWithApproval(
	client: JsonlSessionClient, input: ReadRequest, ctx: ExtensionContext,
	signal?: AbortSignal, recipient?: ReadRecipient,
): Promise<{ result: unknown; active: AbortSignal; reviewId?: string }> {
	const visual = input.view === "image";
	if (visual && !recipient) throw new Error("Visual reads require a verified model recipient.");
	recipient?.assertCurrent();
	const initial = timedRead(signal);
	try {
		return { result: await client.request("read.file", input, initial), active: initial };
	} catch (error) {
		if (!(error instanceof HarmonyError && error.code === "permission_required") || !ctx.hasUI) throw error;
	}
	if (!recipient) throw new Error("An approved read requires a verified model recipient.");
	const preview = exactReview(await client.request("read.prepare", input, timedRead(signal)), input, ctx.cwd);
	recipient?.assertCurrent();
	const shown = [
		`Workspace: ${quotedReadField(preview.workspace)}`,
		`File: ${quotedReadField(preview.path)}`,
		`Model: ${quotedReadField(recipient.label())}`,
		...(visual ? ["Mode: visual attachment"] :
			[`Line offset: ${preview.offset}; maximum lines: ${preview.limit}`]),
		...(preview.line_byte_offset === null ? [] : [`Line byte offset: ${preview.line_byte_offset}`]),
		...(preview.page !== null ? [`PDF page: ${preview.page}`] : ["If PDF: page 1 only"]),
	].join("\n");
	if (!await reviewPages(ctx, visual ? "Show this image to the selected model?" : "Send text from this exact file to the selected model?",
		shown, visual ? "Show this image once" : "Read this file once", signal)) {
		throw new Error("File read declined. No content was returned.");
	}
	signal?.throwIfAborted();
	recipient?.assertCurrent();
	const active = timedRead(signal);
	const result = await client.request("read.approve", { review_id: preview.review_id }, active);
	return { result, active, reviewId: preview.review_id };
}
