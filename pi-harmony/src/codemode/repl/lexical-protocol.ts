import { Type, type Static } from "typebox";

export const MAX_CHECKPOINT = 512 * 1024;
export const HEX = "^[a-f0-9]{64}(?![\\s\\S])";
export const Snapshot = Type.Object(
  {
    engine: Type.String({ pattern: HEX }),
    encoded: Type.String({
      minLength: 4,
      maxLength: MAX_CHECKPOINT,
      pattern: "^[A-Za-z0-9+/]+={0,2}(?![\\s\\S])",
    }),
  },
  { additionalProperties: false },
);
export type Snapshot = Static<typeof Snapshot>;
export const CellInput = Type.Object(
  {
    code: Type.String({ minLength: 1, maxLength: 32768 }),
    timeoutMs: Type.Integer({ minimum: 1, maximum: 10_000 }),
    outputBytes: Type.Integer({ minimum: 1, maximum: 4000 }),
    snapshot: Type.Optional(Snapshot),
  },
  { additionalProperties: false },
);
export const CellOutput = Type.Union([
  Type.Object(
    {
      ok: Type.Literal(true),
      snapshot: Snapshot,
      output: Type.String({ maxLength: 4100 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ok: Type.Literal(false),
      reason: Type.Union([
        Type.Literal("cell_failed"),
        Type.Literal("incompatible_snapshot"),
        Type.Literal("checkpoint_limit"),
      ]),
    },
    { additionalProperties: false },
  ),
]);
export type CellOutput = Static<typeof CellOutput>;
