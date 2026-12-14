import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const strict = { additionalProperties: false } as const;
const id = Type.String({ minLength: 1, maxLength: 32, pattern: "^[a-z][a-z0-9_-]*$" });
export const questions = Type.Array(Type.Object({
	id,
	header: Type.String({ minLength: 1, maxLength: 64 }),
	question: Type.String({ minLength: 1, maxLength: 280 }),
	options: Type.Optional(Type.Array(Type.Object({
		id,
		label: Type.String({ minLength: 1, maxLength: 80 }),
		description: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
	}, strict), { minItems: 1, maxItems: 6 })),
	multiple: Type.Optional(Type.Boolean()),
}, strict), { minItems: 1, maxItems: 6 });

export type Prompt = Static<typeof questions>[number];
export interface Answer { questionId: string; optionIds: string[]; text?: string }
interface Draft { prompt: Prompt; answer: Answer }
type View = { kind: "review" } | { kind: "page"; index: number; returnTo: "sequence" | "review" };
const invalidChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const validId = /^[a-z][a-z0-9_-]{0,31}$/u;
function visible(value: string, bytes: number): string {
	const text = value.trim();
	if (!text || invalidChars.test(text) || Buffer.byteLength(text) > bytes) throw new Error("Use short, visible text for questions and answers.");
	return text;
}

export function validateQuestions(prompts: unknown): Prompt[] {
	if (!Value.Check(questions, prompts)) throw new Error("Provide 1–6 valid questions.");
	const seen = new Set<string>();
	return prompts.map(prompt => {
		if (!validId.test(prompt.id) || seen.has(prompt.id)) throw new Error("Question IDs must be distinct.");
		seen.add(prompt.id);
		const ids = new Set<string>();
		const labels = new Set<string>();
		if ((prompt.options?.length ?? 0) > 6 || (prompt.multiple && !prompt.options?.length)) {
			throw new Error("Multi-select requires options; provide at most six.");
		}
		return {
			...prompt,
			header: visible(prompt.header, 64),
			question: visible(prompt.question, 280),
			options: prompt.options?.map(option => {
				const label = visible(option.label, 80);
				const normalized = label.normalize("NFC").toLowerCase();
				if (!validId.test(option.id) || ids.has(option.id) || labels.has(normalized)) throw new Error("Option IDs and labels must be distinct.");
				ids.add(option.id);
				labels.add(normalized);
				return { ...option, label, description: option.description === undefined ? undefined : visible(option.description, 160) };
			}),
		};
	});
}

export async function runForm(ctx: ExtensionContext, prompts: Prompt[], signal: AbortSignal): Promise<Answer[] | undefined> {
	const drafts: Draft[] = prompts.map(prompt => ({ prompt, answer: { questionId: prompt.id, optionIds: [] } }));
	const opts = { signal, blockedKind: "question" as const };
	const CANCEL = "Cancel questionnaire";
	const NEXT = "Next";
	const BACK = "Previous question";
	const OTHER = "Type your own answer";
	const CLEAR = "Remove typed answer";
	const SEND = "Send answers";
	let view: View = { kind: "page", index: 0, returnTo: "sequence" };
	while (!signal.aborted) {
		switch (view.kind) {
			case "review": {
				const rows = drafts.map(({ prompt, answer }, index) => {
					const labels = answer.optionIds.map(id => prompt.options?.find(o => o.id === id)?.label);
					return `${index + 1}. ${prompt.header}: ${[...labels, answer.text].filter(Boolean).join("; ")}`;
				});
				const edits = drafts.map(({ prompt }, index) => `Edit ${index + 1}: ${prompt.header}`);
				const value = await ctx.ui.select("Questions · Review answers\n" + rows.join("\n"), [CANCEL, ...edits, SEND], opts);
				if (signal.aborted || value === undefined || value === CANCEL) return undefined;
				if (value === SEND) return drafts.map(({ answer }) => answer);
				const selected = edits.indexOf(value);
				if (selected < 0) return undefined;
				view = { kind: "page", index: selected, returnTo: "review" };
				break;
			}
			case "page": {
				const index: number = view.index;
				const returnTo: "sequence" | "review" = view.returnTo;
				const draft = drafts[index];
				if (!draft) return undefined;
				const { prompt, answer } = draft;
				const selected = new Set(answer.optionIds);
				const options = (prompt.options ?? []).map((option, index) => ({
					id: option.id,
					label: `${selected.has(option.id) ? "[x]" : "[ ]"} ${index + 1}. ${option.label}${option.description ? " · " + option.description : ""}`,
				}));
				const canAdvance = !!(answer.optionIds.length || answer.text);
				const result = await ctx.ui.select(
					`Questions · ${index + 1}/${prompts.length} · ${prompt.header}\n${prompt.question}${answer.text ? "\nTyped: " + answer.text : ""}`,
					[CANCEL, ...options.map(item => item.label), OTHER, ...(answer.text ? [CLEAR] : []),
						...(returnTo === "sequence" && index > 0 ? [BACK] : []), ...(canAdvance ? [NEXT] : [])],
					opts,
				);
				if (signal.aborted || result === undefined || result === CANCEL) return undefined;
				if (result === OTHER) {
					const text = await ctx.ui.input(prompt.question, answer.text ?? "Your answer", opts);
					if (signal.aborted) return undefined;
					if (typeof text !== "string" || !text.trim()) continue;
					try { answer.text = visible(text, 256); }
					catch { ctx.ui.notify("Use a visible answer of at most 256 UTF-8 bytes.", "warning"); continue; }
					if (!prompt.multiple) answer.optionIds = [];
				} else if (result === CLEAR && answer.text) {
					delete answer.text;
				} else if (result === BACK && returnTo === "sequence" && index > 0) {
					view = { kind: "page", index: index - 1, returnTo };
				} else if (result === NEXT && canAdvance) {
					view = returnTo === "review" || index + 1 === drafts.length
						? { kind: "review" } : { kind: "page", index: index + 1, returnTo };
				} else {
					const option = options.find(item => item.label === result);
					if (!option) return undefined;
					if (prompt.multiple) {
						if (selected.has(option.id)) selected.delete(option.id); else selected.add(option.id);
						answer.optionIds = options.map(item => item.id).filter(id => selected.has(id));
					} else {
						answer.optionIds = [option.id];
						delete answer.text;
					}
				}
				break;
			}
		}
	}
}
