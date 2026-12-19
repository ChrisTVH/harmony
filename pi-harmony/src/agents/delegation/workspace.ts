import { isAbsolute } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { request } from "../../transport/request.ts";

const Id = Type.String({ pattern: "^[0-9]{1,20}$" });
const Workspace = Type.Object(
  {
    root: Type.String(),
    cwd: Type.String(),
    root_identity: Type.Tuple([Id, Id]),
    cwd_identity: Type.Tuple([Id, Id]),
  },
  { additionalProperties: false },
);

export type DelegationWorkspace = Static<typeof Workspace>;

export async function delegationWorkspace(
  cwd: string,
  signal: AbortSignal,
): Promise<DelegationWorkspace> {
  const value = await request("permissions.delegation_scope", cwd, signal);
  if (
    !Value.Check(Workspace, value) ||
    !isAbsolute(value.root) ||
    !isAbsolute(value.cwd)
  ) {
    throw new Error("Harmony could not verify the delegation workspace.");
  }
  return value;
}

export function sameWorkspace(
  a: DelegationWorkspace,
  b: DelegationWorkspace,
): boolean {
  return (
    a.root === b.root &&
    a.cwd === b.cwd &&
    a.root_identity[0] === b.root_identity[0] &&
    a.root_identity[1] === b.root_identity[1] &&
    a.cwd_identity[0] === b.cwd_identity[0] &&
    a.cwd_identity[1] === b.cwd_identity[1]
  );
}
