import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CANCEL = "Cancel question";
const OTHER = "Type a different answer";
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function label(input: string, bytes: number): string {
	const text = input.trim();
	if (!text || invisible.test(text) || Buffer.byteLength(text, "utf8") > bytes) {
		throw new Error("Use short, visible text for the question and its options.");
	}
	return text;
}

function response(details: { status: "cancelled" } | { status: "answered"; source: "option" | "text"; answer: string }) {
	const text = JSON.stringify(details).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
	return { content: [{ type: "text" as const, text }], details };
}

export function registerQuestion(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "harmony_ask_question",
		label: "Ask the operator",
		description: "Ask one question only when an operator decision or missing detail blocks progress. Offer concrete choices when useful; the operator can answer in their own words or cancel. Never use this tool instead of a tool's authorization or approval dialog.",
		parameters: Type.Object({
			question: Type.String({ minLength: 1, maxLength: 280 }),
			options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 2, maxItems: 5 })),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _update, ctx) {
			if (signal?.aborted) return response({ status: "cancelled" });
			if (!ctx.hasUI) throw new Error("This question requires an interactive Pi session.");
			const question = label(params.question, 280);
			const options = params.options?.map(option => label(option, 64)) ?? [];
			if (params.options && (options.length < 2 || options.length > 5)) {
				throw new Error("Offer two to five choices, or omit choices for a free-form question.");
			}
			const distinct = new Set([CANCEL.toLowerCase(), OTHER.toLowerCase()]);
			for (const option of options) {
				const key = option.toLowerCase();
				if (distinct.has(key)) throw new Error("Choose distinct options that do not duplicate the built-in actions.");
				distinct.add(key);
			}
			const dialog = { signal, blockedKind: "question" as const };
			if (options.length) {
				const choice = await ctx.ui.select(question, [CANCEL, ...options, OTHER], dialog);
				if (signal?.aborted || choice === undefined || choice === CANCEL) return response({ status: "cancelled" });
				if (choice !== OTHER) {
					if (!options.includes(choice)) throw new Error("The operator selection did not match the offered options.");
					return response({ status: "answered", source: "option", answer: choice });
				}
			}
			const answer = await ctx.ui.input(question, "Your answer", dialog);
			if (signal?.aborted || !answer?.trim()) return response({ status: "cancelled" });
			if (Buffer.byteLength(answer, "utf8") > 4096) throw new Error("The operator answer exceeds 4096 UTF-8 bytes.");
			return response({ status: "answered", source: "text", answer });
		},
	});
}

export default function (pi: ExtensionAPI): void {
	if (process.env.HARMONY_ORCHESTRATION_ENABLED === "1") registerQuestion(pi);
}
