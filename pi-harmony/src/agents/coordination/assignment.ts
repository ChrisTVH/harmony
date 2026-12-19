import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { exactSecondaryPath } from "../delegation/artifact.ts";

const Identifier = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^[^\\x00-\\x1f\\x7f]+$",
});
const Text = Type.String({ minLength: 1, maxLength: 8192 });
const Input = Type.Object(
  { resource: Identifier, revision: Identifier, text: Text },
  { additionalProperties: false },
);
const Assignment = Type.Object(
  {
    child: Identifier,
    profileRevision: Identifier,
    recipient: Identifier,
    task: Text,
    inputs: Type.Array(Input, { maxItems: 8 }),
  },
  { additionalProperties: false },
);

type ParsedAssignment = Static<typeof Assignment>;
export interface SealedAssignment extends Readonly<
  Omit<ParsedAssignment, "inputs">
> {
  readonly inputs: readonly Readonly<Static<typeof Input>>[];
}

export function sealAssignment(value: unknown): SealedAssignment {
  if (
    !Value.Check(Assignment, value) ||
    !value.task.trim() ||
    value.task.includes("\0")
  ) {
    throw new Error("Invalid primary assignment.");
  }
  const seen = new Set<string>();
  const inputs = value.inputs.map(({ resource, revision, text }) => {
    if (
      !exactSecondaryPath(resource) ||
      seen.has(resource) ||
      text.includes("\0")
    )
      throw new Error("Invalid primary input snapshot.");
    seen.add(resource);
    return Object.freeze({ resource, revision, text });
  });
  if (
    Buffer.byteLength(value.task) > 8192 ||
    inputs.reduce((total, input) => total + Buffer.byteLength(input.text), 0) >
      32_768
  ) {
    throw new Error("Primary assignment exceeds its input limit.");
  }
  return Object.freeze({
    child: value.child,
    profileRevision: value.profileRevision,
    recipient: value.recipient,
    task: value.task,
    inputs: Object.freeze(inputs),
  });
}
