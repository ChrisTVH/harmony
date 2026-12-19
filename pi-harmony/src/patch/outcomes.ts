import { quotedField } from "../interaction/quote.ts";
import { HarmonyError } from "../transport/request.ts";
import {
  parseContextLocation,
  parsePartialApply,
  type PartialPatch,
  type PatchPreview,
} from "./schema.ts";
import { summarizeChange } from "./presentation.ts";

interface Rejected<D> {
  isError: true;
  content: { type: "text"; text: string }[];
  details: D;
}

interface ContextFailure {
  status: "context_mismatch" | "ambiguous_context";
  path: string;
  line: number;
  candidate_line?: number;
}

export interface UnknownPatch {
  status: "outcome_unknown";
}
export type PatchRecovery =
  (PartialPatch & { status: "partial_apply" }) | UnknownPatch;

function rejected<D>(text: string, details: D): Rejected<D> {
  return { isError: true, content: [{ type: "text", text }], details };
}

export function contextFailure(
  error: unknown,
): Rejected<ContextFailure> | undefined {
  if (
    !(error instanceof HarmonyError) ||
    (error.code !== "context_mismatch" && error.code !== "ambiguous_context")
  )
    return;
  const location = parseContextLocation(error.data);
  if (!location) return;
  const { path, line, candidate_line } = location;
  const status = error.code;
  const text =
    status === "context_mismatch"
      ? "Patch context did not match"
      : "Patch context was ambiguous";
  const hint =
    status === "context_mismatch" && candidate_line !== undefined
      ? candidate_line
      : undefined;
  const next =
    hint !== undefined
      ? ` Re-read file line ${hint} for a possible match and regenerate the exact patch.`
      : " Re-read the file and supply exact, unique context.";
  return rejected(
    `${text} in ${quotedField(path)} (patch line ${line}). No files were changed.${next}`,
    {
      status,
      path,
      line,
      ...(hint !== undefined ? { candidate_line: hint } : {}),
    },
  );
}

export function unknownOutcome(): Rejected<UnknownPatch> {
  return rejected(
    "Patch outcome is unknown. Inspect the workspace before retrying; do not assume it is unchanged.",
    { status: "outcome_unknown" },
  );
}

export function partialOutcome(
  value: unknown,
  preview: PatchPreview,
): Rejected<PatchRecovery> {
  const partial = parsePartialApply(value, preview);
  if (!partial) return unknownOutcome();
  const { completed, failed } = partial;
  const remaining = preview.diffs.length - completed.length - 1;
  const target =
    failed.change.kind === "moved"
      ? quotedField(failed.change.from) +
        " → " +
        quotedField(failed.change.path)
      : quotedField(failed.change.path);
  const lines = [
    "Patch stopped after a partial write. Inspect the workspace before retrying.",
    ...completed.map((change) => "Confirmed: " + summarizeChange(change)),
    `Stopped at ${failed.step}: ${target} (${failed.code}).`,
    ...(failed.change.kind === "moved" && failed.path !== undefined
      ? [`Failed path: ${quotedField(failed.path)}.`]
      : []),
    ...(failed.destination_written
      ? [
          "Move destination was written, but removal of the source was not confirmed.",
        ]
      : []),
    ...(remaining
      ? [`${remaining} later plan step(s) were not attempted.`]
      : []),
  ];
  return rejected(lines.join("\n"), { status: "partial_apply", ...partial });
}
