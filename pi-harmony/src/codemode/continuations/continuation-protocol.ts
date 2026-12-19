import { Type, type Static } from "typebox";
import { Snapshot } from "../repl/lexical-protocol.ts";

const Bounds = { outputBytes: Type.Integer({ minimum: 1, maximum: 4000 }) };
export const ContinuationInput = Type.Union([
  Type.Object(
    {
      phase: Type.Literal("start"),
      code: Type.String({ minLength: 1, maxLength: 32768 }),
      ...Bounds,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      phase: Type.Literal("resume"),
      snapshot: Snapshot,
      receipt: Type.String({ maxLength: 4000 }),
      ...Bounds,
    },
    { additionalProperties: false },
  ),
]);
export type ContinuationInput = Static<typeof ContinuationInput>;

export const ContinuationResult = Type.Union([
  Type.Object(
    { phase: Type.Literal("waiting"), snapshot: Snapshot },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      phase: Type.Literal("complete"),
      output: Type.String({ maxLength: 4000 }),
    },
    { additionalProperties: false },
  ),
]);
export type ContinuationResult = Static<typeof ContinuationResult>;
