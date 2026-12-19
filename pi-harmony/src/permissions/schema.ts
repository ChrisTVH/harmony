import { isAbsolute } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
export const StandingScopeSchema = Type.Object(
  {
    project: Type.String({ minLength: 1 }),
    profile: Type.String({ pattern: "^[a-z0-9_-]{1,48}$" }),
  },
  closed,
);
export const EntrySchema = Type.Object(
  {
    key: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    label: Type.String({ minLength: 1 }),
  },
  closed,
);
const Decision = Type.Union([
  Type.Object(
    {
      effect: Type.Literal("allow"),
      fresh_review: Type.Optional(Type.Boolean()),
    },
    closed,
  ),
  Type.Object({ effect: Type.Literal("deny") }, closed),
  Type.Object(
    {
      effect: Type.Literal("ask"),
      standing: Type.Optional(StandingScopeSchema),
      fresh_review: Type.Optional(Type.Boolean()),
    },
    closed,
  ),
]);
const Capabilities = Type.Object({
  permission_enforcement: Type.Literal("backend-v1"),
});

export type StandingScope = Static<typeof StandingScopeSchema>;
export type GrantEntry = Static<typeof EntrySchema>;
export type PolicyDecision = Static<typeof Decision>;

export function parseStandingScope(value: unknown): StandingScope {
  if (
    !Value.Check(StandingScopeSchema, value) ||
    !isAbsolute(value.project) ||
    value.project.includes("\0")
  ) {
    throw new Error("Invalid Harmony standing permission scope.");
  }
  return value;
}

export function parsePolicyDecision(value: unknown): PolicyDecision {
  if (!Value.Check(Decision, value))
    throw new Error("Invalid Harmony permission policy result.");
  if (value.effect === "ask" && value.standing !== undefined)
    parseStandingScope(value.standing);
  return value;
}

export function hasPolicyEnforcement(value: unknown): boolean {
  return Value.Check(Capabilities, value);
}
