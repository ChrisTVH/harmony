import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const strict = { additionalProperties: false } as const;
const id = Type.String({
  minLength: 1,
  maxLength: 32,
  pattern: "^[a-z][a-z0-9_-]*$",
});
export const questions = Type.Array(
  Type.Object(
    {
      id,
      header: Type.String({ minLength: 1, maxLength: 64 }),
      question: Type.String({ minLength: 1, maxLength: 280 }),
      options: Type.Optional(
        Type.Array(
          Type.Object(
            {
              id,
              label: Type.String({ minLength: 1, maxLength: 80 }),
              description: Type.Optional(
                Type.String({ minLength: 1, maxLength: 160 }),
              ),
            },
            strict,
          ),
          { minItems: 1, maxItems: 6 },
        ),
      ),
      multiple: Type.Optional(Type.Boolean()),
    },
    strict,
  ),
  { minItems: 1, maxItems: 6 },
);

export type Prompt = Static<typeof questions>[number];
export interface Answer {
  questionId: string;
  optionIds: string[];
  text?: string;
}
const invalidChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const validId = /^[a-z][a-z0-9_-]{0,31}$/u;
export function visible(value: string, bytes: number): string {
  const text = value.trim();
  if (!text || invalidChars.test(text) || Buffer.byteLength(text) > bytes)
    throw new Error("Use short, visible text for questions and answers.");
  return text;
}

export function validateQuestions(prompts: unknown): Prompt[] {
  if (!Value.Check(questions, prompts))
    throw new Error("Provide 1–6 valid questions.");
  const seen = new Set<string>();
  return prompts.map((prompt) => {
    if (!validId.test(prompt.id) || seen.has(prompt.id))
      throw new Error("Question IDs must be distinct.");
    seen.add(prompt.id);
    const ids = new Set<string>();
    const labels = new Set<string>();
    if (
      (prompt.options?.length ?? 0) > 6 ||
      (prompt.multiple && !prompt.options?.length)
    ) {
      throw new Error("Multi-select requires options; provide at most six.");
    }
    return {
      ...prompt,
      header: visible(prompt.header, 64),
      question: visible(prompt.question, 280),
      options: prompt.options?.map((option) => {
        const label = visible(option.label, 80);
        const normalized = label.normalize("NFC").toLowerCase();
        if (
          !validId.test(option.id) ||
          ids.has(option.id) ||
          labels.has(normalized)
        )
          throw new Error("Option IDs and labels must be distinct.");
        ids.add(option.id);
        labels.add(normalized);
        return {
          ...option,
          label,
          description:
            option.description === undefined
              ? undefined
              : visible(option.description, 160),
        };
      }),
    };
  });
}
