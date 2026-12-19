import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const Thinking = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

const Generation = Type.Object(
  {
    model: Type.Optional(
      Type.String({
        pattern:
          "^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_./:@-]*(?![\\s\\S])",
        maxLength: 200,
      }),
    ),
    thinking: Type.Optional(Thinking),
    temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
    top_p: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1 })),
    max_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 128 })),
  },
  { additionalProperties: false },
);

export type GenerationOptions = Static<typeof Generation>;

export function parseGeneration(raw: string): GenerationOptions | undefined {
  if (!raw) return;
  const entries = new Map<string, string | number>();
  for (const line of raw.trimEnd().split("\n")) {
    const match =
      /^(model|thinking|temperature|top_p|max_steps): ([^\r\n]+)$/u.exec(line);
    const key = match?.[1];
    const value = match?.[2];
    if (key === undefined || value === undefined || entries.has(key))
      throw new Error("Invalid agent generation fields.");
    if (key === "model" || key === "thinking") entries.set(key, value);
    else {
      if (
        !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(value) ||
        (key === "max_steps" && value.includes("."))
      ) {
        throw new Error("Invalid numeric agent generation field.");
      }
      entries.set(key, Number(value));
    }
  }
  const parsed: unknown = Object.fromEntries(entries);
  if (!Value.Check(Generation, parsed))
    throw new Error("Invalid agent generation settings.");
  return parsed;
}
