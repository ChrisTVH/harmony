import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { projectResource, type SecondaryAuthority } from "./authority.ts";
import type { JsonlSessionClient } from "../../transport/session.ts";
import type { EvidenceFile } from "./artifact.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const JSON_CHECK = "json.syntax";
const Result = Type.Union([
  Type.Object(
    { status: Type.Literal("valid") },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("invalid") },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("unavailable"),
      reason: Type.Union([
        Type.Literal("byte_limit"),
        Type.Literal("depth_limit"),
      ]),
    },
    { additionalProperties: false },
  ),
]);

interface CheckReceipt {
  check: typeof JSON_CHECK;
  version: 1;
  index: number;
  input_digest: string;
  result: Static<typeof Result>;
  candidate_id?: string;
}

export type JsonCheckRunner = (
  index: number,
  file: EvidenceFile,
  signal: AbortSignal,
) => Promise<CheckReceipt>;

export async function authorizeJsonChecks(
  authority: SecondaryAuthority,
  workspace: DelegationWorkspace,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  if (!paths.length) return;
  const resources = paths.map(
    (path) => JSON_CHECK + ":" + projectResource(workspace, path),
  );
  if ((await authority.check("delegate.check", resources, signal)) === "deny") {
    throw new Error(
      "The delegation policy refuses a JSON check on this evidence.",
    );
  }
}

export async function checkJsonSnapshot(
  client: Pick<JsonlSessionClient, "request">,
  index: number,
  file: EvidenceFile,
  signal: AbortSignal,
  candidateId?: string,
): Promise<CheckReceipt> {
  const value = await client.request(
    "checks.json_syntax",
    { text: file.text },
    signal,
  );
  if (!Value.Check(Result, value))
    throw new Error("Harmony returned an invalid JSON check receipt.");
  return {
    check: JSON_CHECK,
    version: 1,
    index,
    input_digest: createHash("sha256").update(file.text).digest("hex"),
    result: value,
    ...(candidateId ? { candidate_id: candidateId } : {}),
  };
}
