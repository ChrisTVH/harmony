import {
  confirmChoice,
  inputText,
  selectOption,
} from "../../src/tui/host/operator.ts";
import { runForm } from "../../src/tui/screens/questions.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { policyDecision, interact } from "../../src/interaction/lifecycle.ts";
import {
  modelIdentity,
  physicalDestination,
  recipientLabel,
  sameDestination,
} from "../../src/interaction/delivery.ts";
import {
  decideStanding,
  saveStanding,
  standingEnabled,
  useStanding,
} from "../../src/permissions/operator.ts";
import { exactGrant } from "../../src/permissions/store.ts";
import {
  QUESTION_ACTION,
  QUESTION_RESOURCE,
  QUESTION_TOOL,
} from "../../src/questions/contract.ts";
import {
  questions,
  validateQuestions,
  type Answer,
  type Prompt,
} from "../../src/questions/form.ts";

const CANCEL = "Cancel question";
const OTHER = "Type a different answer";
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function label(input: string, bytes: number): string {
  const text = input.trim();
  if (
    !text ||
    invisible.test(text) ||
    Buffer.byteLength(text, "utf8") > bytes
  ) {
    throw new Error(
      "Use short, visible text for the question and its options.",
    );
  }
  return text;
}

const Parameters = Type.Object(
  {
    questions: Type.Optional(questions),
    question: Type.Optional(Type.String({ minLength: 1, maxLength: 280 })),
    options: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        minItems: 2,
        maxItems: 5,
      }),
    ),
  },
  { additionalProperties: false },
);
type Proposed = Static<typeof Parameters>;
type PromptInput =
  | { kind: "form"; prompts: Prompt[] }
  | { kind: "single"; question: string; options: string[] };
type Details =
  | { status: "cancelled" }
  | { status: "answered"; source: "option" | "text"; answer: string }
  | { status: "answered"; answers: Answer[] };

function parseInput(input: unknown): PromptInput {
  if (!Value.Check(Parameters, input))
    throw new Error("Invalid question parameters.");
  const params: Proposed = input;
  if (params.questions !== undefined) {
    if (params.question !== undefined || params.options !== undefined) {
      throw new Error("Provide questions or the legacy question, not both.");
    }
    return { kind: "form", prompts: validateQuestions(params.questions) };
  }
  if (params.question === undefined)
    throw new Error("Provide at least one question.");
  const question = label(params.question, 280);
  const options = params.options?.map((option) => label(option, 64)) ?? [];
  const distinct = new Set([CANCEL.toLowerCase(), OTHER.toLowerCase()]);
  for (const option of options) {
    const key = option.toLowerCase();
    if (distinct.has(key))
      throw new Error(
        "Choose distinct options that do not duplicate the built-in actions.",
      );
    distinct.add(key);
  }
  return { kind: "single", question, options };
}

function response(details: Details): AgentToolResult<Details> {
  const text = JSON.stringify(details).replace(
    /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) =>
      char
        .split("")
        .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
        .join(""),
  );
  return { content: [{ type: "text" as const, text }], details };
}

function cancellation(reason: string): AgentToolResult<Details> {
  return {
    content: [
      { type: "text", text: JSON.stringify({ status: "cancelled", reason }) },
    ],
    details: { status: "cancelled" },
  };
}

export function registerQuestion(pi: ExtensionAPI): void {
  pi.registerTool({
    name: QUESTION_TOOL,
    label: "Questions",
    executionMode: "sequential",
    description:
      "Ask the operator one or more questions when user input is needed. Use questions with stable IDs and optional choices. The operator can select choices, type an answer, review and submit. Call alone. Answers do not authorize other tools.",
    parameters: Parameters,
    async execute(_id, params, signal, _update, ctx) {
      if (signal?.aborted || ctx.signal?.aborted)
        return cancellation(
          "The question was interrupted before it was shown.",
        );
      if (!ctx.hasUI)
        throw new Error("This question requires an interactive Pi session.");
      const input = parseInput(params);
      const owner = ctx.sessionManager;
      const id = owner.getSessionId();
      const leaf = owner.getLeafId();
      const cwd = ctx.cwd;
      const rules = process.env.HARMONY_PERMISSION_RULES;
      const binary = process.env.HARMONY_BIN;
      const model = ctx.model;
      const identity = modelIdentity(model);
      const destination = physicalDestination(model);
      const current = () =>
        !signal?.aborted &&
        !ctx.signal?.aborted &&
        ctx.sessionManager === owner &&
        owner.getSessionId() === id &&
        owner.getLeafId() === leaf &&
        ctx.cwd === cwd &&
        process.env.HARMONY_PERMISSION_RULES === rules &&
        process.env.HARMONY_BIN === binary &&
        (identity
          ? sameDestination(ctx.model, identity)
          : model === undefined && ctx.model === undefined);
      const cancel = (reason: string) =>
        cancellation(
          signal?.aborted || ctx.signal?.aborted
            ? "The question was interrupted; no answer was submitted."
            : !current()
              ? "The question scope changed; no answer was shared."
              : reason,
        );
      if (!current())
        return cancel("The question scope could not be verified.");
      const decision = await interact(ctx, signal, (active) =>
        policyDecision(ctx, QUESTION_ACTION, [QUESTION_RESOURCE], active),
      );
      if (!decision || !current())
        return cancel(
          "The questionnaire permission check ended without a decision.",
        );
      const { effect } = decision;
      const standing =
        decision.effect === "ask" ? decision.standing : undefined;
      if (effect === "deny")
        throw new Error("Questions are denied by the local policy.");
      const grant =
        effect === "ask" &&
        destination &&
        standingEnabled(ctx, "remember_questions")
          ? exactGrant(
              standing,
              ctx.cwd,
              QUESTION_ACTION,
              [QUESTION_RESOURCE, destination],
              recipientLabel(destination),
            )
          : undefined;
      const choice =
        grant &&
        (await decideStanding(
          ctx,
          "Allow this model to present questionnaires?",
          [
            grant.label,
            "Allows opening questionnaires only. Answers still require an explicit submission.",
          ].join("\n"),
          "Present this questionnaire once",
          "remember_questions",
          signal,
          grant,
        ));
      if (!current() || (grant && !choice))
        return cancel("Permission to open the questionnaire was not granted.");
      const stillAllowed = async (active: AbortSignal): Promise<boolean> => {
        if (active.aborted || !current()) return false;
        const fresh = await policyDecision(
          ctx,
          QUESTION_ACTION,
          [QUESTION_RESOURCE],
          active,
        );
        if (active.aborted || !current() || fresh.effect !== effect)
          return false;
        if (!grant) return true;
        return (
          fresh.effect === "ask" &&
          !!destination &&
          standingEnabled(ctx, "remember_questions") &&
          exactGrant(
            fresh.standing,
            cwd,
            QUESTION_ACTION,
            [QUESTION_RESOURCE, destination],
            recipientLabel(destination),
          )?.key === grant.key &&
          (choice !== "saved" || useStanding(ctx, "remember_questions", grant))
        );
      };
      let cancellationReason =
        "The operator cancelled or closed the question without submitting an answer. Do not assume an answer.";
      const answerQuestion = async (active: AbortSignal) => {
        if (effect === "ask" && !grant) {
          const confirmed = await confirmChoice(
            ctx.ui,
            "Permission",
            "Allow this agent to present a questionnaire?",
            {
              signal: active,
              blockedKind: "permission",
            },
          );
          if (confirmed !== true) {
            cancellationReason =
              "The operator did not approve opening the questionnaire.";
            return undefined;
          }
        }
        if (!(await stillAllowed(active))) {
          cancellationReason =
            "The questionnaire permission changed; no answer was shared.";
          return undefined;
        }
        switch (input.kind) {
          case "form": {
            const answers = await runForm(ctx, input.prompts, active);
            return answers && response({ status: "answered", answers });
          }
          case "single": {
            const { question, options } = input;
            const dialog = { signal: active, blockedKind: "question" as const };
            if (options.length) {
              const choice = await selectOption(
                ctx.ui,
                question,
                [CANCEL, ...options, OTHER],
                dialog,
              );
              if (active.aborted || choice === undefined || choice === CANCEL)
                return undefined;
              if (choice !== OTHER) {
                if (!options.includes(choice))
                  throw new Error(
                    "The operator selection did not match the offered options.",
                  );
                return response({
                  status: "answered",
                  source: "option",
                  answer: choice,
                });
              }
            }
            const answer = await inputText(
              ctx.ui,
              question,
              "Your answer",
              dialog,
            );
            if (active.aborted || typeof answer !== "string" || !answer.trim())
              return undefined;
            if (Buffer.byteLength(answer, "utf8") > 4096)
              throw new Error("The operator answer exceeds 4096 UTF-8 bytes.");
            return response({ status: "answered", source: "text", answer });
          }
        }
      };
      const outcome = await interact(ctx, signal, async (active) => {
        if (!current()) return undefined;
        const answer = await answerQuestion(active);
        if (!answer || (await stillAllowed(active))) return { answer };
        cancellationReason =
          "The questionnaire permission changed; no answer was shared.";
        return { answer: undefined };
      });
      if (!outcome || !current())
        return cancel("The question was interrupted; no answer was shared.");
      if (!outcome.answer) return cancel(cancellationReason);
      if (choice === "remember") saveStanding(ctx, "remember_questions", grant);
      return outcome.answer;
    },
  });
}

export default function (pi: ExtensionAPI): void {
  if (process.env.HARMONY_ORCHESTRATION_ENABLED === "1") registerQuestion(pi);
}
