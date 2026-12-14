import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { policyDecision, interact, stopTurn } from "../src/interaction/lifecycle.ts";
import { physicalDestination, recipientLabel, sameDestination } from "../src/interaction/delivery.ts";
import { decideStanding, saveStanding } from "../src/permissions/operator.ts";
import { exactGrant } from "../src/permissions/store.ts";
import { questions, runForm, validateQuestions } from "../src/questions/form.ts";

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

function response(details: { status: "cancelled" } | { status: "answered"; source: "option" | "text"; answer: string } | { status: "answered"; answers: NonNullable<Awaited<ReturnType<typeof runForm>>> }) {
	const text = JSON.stringify(details).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
	return { content: [{ type: "text" as const, text }], details };
}

export function registerQuestion(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "harmony_ask_question",
		label: "Questions",
		executionMode: "sequential",
		description: "Ask the operator one or more questions when user input is needed. Use questions with stable IDs and optional choices. The operator can select choices, type an answer, review and submit. Call alone. Answers do not authorize other tools.",
		parameters: Type.Object({
			questions: Type.Optional(questions),
			question: Type.Optional(Type.String({ minLength: 1, maxLength: 280 })),
			options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 2, maxItems: 5 })),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _update, ctx) {
			if (signal?.aborted) return response({ status: "cancelled" });
			if (!ctx.hasUI) throw new Error("This question requires an interactive Pi session.");
			const form = params.questions === undefined ? undefined : validateQuestions(params.questions);
			let question: string | undefined;
			let options: string[] = [];
			if (form) {
				if (params.question !== undefined || params.options !== undefined) throw new Error("Provide questions or the legacy question, not both.");
			} else {
				if (params.question === undefined) throw new Error("Provide at least one question.");
				question = label(params.question, 280);
				options = params.options?.map(option => label(option, 64)) ?? [];
				if (params.options && (options.length < 2 || options.length > 5)) {
					throw new Error("Offer two to five choices, or omit choices for a free-form question.");
				}
				const distinct = new Set([CANCEL.toLowerCase(), OTHER.toLowerCase()]);
				for (const option of options) {
					const key = option.toLowerCase();
					if (distinct.has(key)) throw new Error("Choose distinct options that do not duplicate the built-in actions.");
					distinct.add(key);
				}
			}
			const { effect, standing } = await policyDecision(ctx, "question", ["operator"], signal);
			if (effect === "deny") throw new Error("Questions are denied by the local policy.");
			const destination = standing ? physicalDestination(ctx.model) : undefined;
			const grant = effect === "ask" && destination ? exactGrant(standing, ctx.cwd, "question",
				["operator", destination], recipientLabel(destination)) : undefined;
			const choice = grant && await decideStanding(ctx, "Allow this model to present questionnaires?", [
				grant.label, "Allows opening questionnaires only. Answers still require an explicit submission.",
			].join("\n"), "Present this questionnaire once", signal, grant);
			if (grant && !choice) {
				stopTurn(ctx);
				return response({ status: "cancelled" });
			}
			const outcome = await interact(ctx, signal, async active => {
				if (effect === "ask" && !grant) {
					const confirmed = await ctx.ui.confirm("Permission", "Allow this agent to present a questionnaire?", {
						signal: active, blockedKind: "permission",
					});
					if (confirmed !== true) return undefined;
				}
				if (active.aborted) return undefined;
				if (form) {
					const answers = await runForm(ctx, form, active);
					return answers && response({ status: "answered", answers });
				}
				if (question === undefined) throw new Error("Invalid question.");
				const dialog = { signal: active, blockedKind: "question" as const };
				if (options.length) {
					const choice = await ctx.ui.select(question, [CANCEL, ...options, OTHER], dialog);
					if (active.aborted || choice === undefined || choice === CANCEL) return undefined;
					if (choice !== OTHER) {
						if (!options.includes(choice)) throw new Error("The operator selection did not match the offered options.");
						return response({ status: "answered", source: "option", answer: choice });
					}
				}
				const answer = await ctx.ui.input(question, "Your answer", dialog);
				if (active.aborted || typeof answer !== "string" || !answer.trim()) return undefined;
				if (Buffer.byteLength(answer, "utf8") > 4096) throw new Error("The operator answer exceeds 4096 UTF-8 bytes.");
				return response({ status: "answered", source: "text", answer });
			});
			if (!outcome || (grant && !sameDestination(ctx.model, destination!))) {
				stopTurn(ctx);
				return response({ status: "cancelled" });
			}
			if (choice === "remember" && !signal?.aborted) saveStanding(ctx, grant);
			return outcome;
		},
	});
}

export default function (pi: ExtensionAPI): void {
	if (process.env.HARMONY_ORCHESTRATION_ENABLED === "1") registerQuestion(pi);
}
