import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Id = Type.Integer({ minimum: 1, maximum: 4_294_967_295 });
const State = Type.Union([
  Type.Literal("open"),
  Type.Literal("paused"),
  Type.Literal("completed"),
  Type.Literal("abandoned"),
]);
const Status = Type.Object(
  { id: Id, state: State },
  { additionalProperties: false },
);
const Criteria = Type.Object(
  {
    text: Type.String({ minLength: 1, maxLength: 240 }),
    current: Type.Boolean(),
    evidence: Type.Union([
      Type.Null(),
      Type.String({ minLength: 1, maxLength: 256 }),
    ]),
  },
  { additionalProperties: false },
);
const Record = Type.Object(
  {
    ...Status.properties,
    version: Type.Literal(1),
    archived: Type.Boolean(),
    revision: Type.Integer({ minimum: 1, maximum: 4_294_967_294 }),
    objective: Type.String({ minLength: 1, maxLength: 512 }),
    criteria: Type.Array(Criteria, { minItems: 1, maxItems: 8 }),
    created_at: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    updated_at: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false },
);
const List = Type.Array(Status, { maxItems: 64 });

export type Goal = Static<typeof Record>;
type GoalStatus = Static<typeof Status>;

export function validGoalText(value: string, maxBytes: number): boolean {
  return (
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    !/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)
  );
}

export function validGoalReference(value: string): boolean {
  return validGoalText(value, 256) && !/[^a-zA-Z0-9 ._:/#@+()-]/u.test(value);
}

export function parseGoal(value: unknown): Goal {
  if (
    !Value.Check(Record, value) ||
    !validGoalText(value.objective, 512) ||
    (value.archived && (value.state === "open" || value.state === "paused")) ||
    value.criteria.some(
      (row) =>
        !validGoalText(row.text, 240) ||
        (row.evidence === null
          ? row.current
          : !validGoalReference(row.evidence)),
    )
  ) {
    throw new Error("Invalid Harmony goal record.");
  }
  return value;
}

export function parseGoals(value: unknown): GoalStatus[] {
  if (!Value.Check(List, value)) throw new Error("Invalid Harmony goal list.");
  return value;
}

const Scope = Type.String({ minLength: 1, maxLength: 8192 });

export function parseGoalScope(value: unknown): string {
  if (!Value.Check(Scope, value))
    throw new Error("Invalid Harmony goal scope.");
  return value;
}
