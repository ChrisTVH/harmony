import { isAbsolute, normalize } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const RawPath = Type.String({ minLength: 1 });
const Line = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const Hunks = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const SyntaxOperation = Type.Union([
  Type.Object({ kind: Type.Literal("add"), path: RawPath, line: Line }, closed),
  Type.Object(
    { kind: Type.Literal("delete"), path: RawPath, line: Line },
    closed,
  ),
  Type.Object(
    { kind: Type.Literal("update"), path: RawPath, line: Line, hunks: Hunks },
    closed,
  ),
  Type.Object(
    {
      kind: Type.Literal("move"),
      path: RawPath,
      line: Line,
      to: RawPath,
      hunks: Hunks,
    },
    closed,
  ),
]);
const Syntax = Type.Object(
  { operations: Type.Array(SyntaxOperation, { maxItems: 128 }) },
  closed,
);
const SyntaxError = Type.Object({ line: Line }, closed);
const ContextLocation = Type.Object(
  { path: RawPath, line: Line, candidate_line: Type.Optional(Line) },
  closed,
);
const Change = Type.Union([
  Type.Object(
    {
      kind: Type.Union([
        Type.Literal("created_directory"),
        Type.Literal("added"),
        Type.Literal("updated"),
        Type.Literal("deleted"),
      ]),
      path: RawPath,
    },
    closed,
  ),
  Type.Object(
    { kind: Type.Literal("moved"), from: RawPath, path: RawPath },
    closed,
  ),
]);
const Changes = Type.Array(Change, { maxItems: 192 });
const Diffs = Type.Array(
  Type.Object({ change: Change, diff: Type.String() }, closed),
  { maxItems: 192 },
);
const Confinement = Type.Optional(Type.Literal("dedicated_tmpfs"));
const Preview = Type.Object(
  {
    workspace: Type.String({ minLength: 1 }),
    approval: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    diffs: Diffs,
    review_required: Type.Optional(Type.Boolean()),
    confinement: Confinement,
  },
  closed,
);
const Applied = Type.Object(
  { changes: Changes, diffs: Diffs, confinement: Confinement },
  closed,
);
const Partial = Type.Object(
  {
    completed: Changes,
    failed: Type.Object(
      {
        change: Change,
        step: Type.Union([
          Type.Literal("create_directory"),
          Type.Literal("write"),
          Type.Literal("delete"),
          Type.Literal("move_destination"),
          Type.Literal("move_source"),
        ]),
        destination_written: Type.Boolean(),
        path: Type.Optional(RawPath),
        code: Type.String({
          maxLength: 48,
          pattern: "^[a-z][a-z0-9_]*(?![\\s\\S])",
        }),
      },
      closed,
    ),
  },
  closed,
);

export type PatchChange = Static<typeof Change>;
export type PatchPreview = Static<typeof Preview>;
export type PartialPatch = Static<typeof Partial>;

export function parsePatchSyntax(value: unknown): Static<typeof Syntax> {
  if (!Value.Check(Syntax, value))
    throw new Error("Invalid Harmony syntax result.");
  return value;
}

export function syntaxErrorLine(value: unknown): number | undefined {
  return Value.Check(SyntaxError, value) ? value.line : undefined;
}

function validPath(path: string): boolean {
  return (
    !path.includes("\0") &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function validChange(change: PatchChange): boolean {
  return (
    validPath(change.path) &&
    (change.kind !== "moved" || validPath(change.from))
  );
}

function sameChange(a: PatchChange, b: PatchChange): boolean {
  return (
    a.kind === b.kind &&
    a.path === b.path &&
    (a.kind !== "moved" || (b.kind === "moved" && a.from === b.from))
  );
}

export function parsePatchPreview(
  value: unknown,
  workspace: string,
  mode: "1" | "tmpfs" = "1",
): PatchPreview {
  if (
    !Value.Check(Preview, value) ||
    !isAbsolute(workspace) ||
    !isAbsolute(value.workspace) ||
    value.confinement !== (mode === "tmpfs" ? "dedicated_tmpfs" : undefined) ||
    value.workspace.split("/").includes("..") ||
    normalize(value.workspace).replace(/\/+$/u, "") !==
      normalize(workspace).replace(/\/+$/u, "") ||
    !value.diffs.every((item) => validChange(item.change))
  ) {
    throw new Error("Invalid Harmony patch preview. No files were changed.");
  }
  return value;
}

export function parsePatchApplied(
  value: unknown,
  preview: PatchPreview,
): Static<typeof Applied> {
  if (
    !Value.Check(Applied, value) ||
    value.confinement !== preview.confinement ||
    value.changes.length !== preview.diffs.length ||
    value.diffs.length !== preview.diffs.length ||
    !value.diffs.every((item, index) => {
      const expected = preview.diffs[index];
      const actual = value.changes[index];
      return (
        expected !== undefined &&
        actual !== undefined &&
        sameChange(actual, expected.change) &&
        sameChange(item.change, expected.change) &&
        item.diff === expected.diff
      );
    })
  ) {
    throw new Error(
      "Invalid Harmony patch summary. Verify the workspace before retrying.",
    );
  }
  return value;
}

export function parseContextLocation(
  value: unknown,
): Static<typeof ContextLocation> | undefined {
  if (Value.Check(ContextLocation, value) && validPath(value.path))
    return value;
}

export function parsePartialApply(
  value: unknown,
  preview: PatchPreview,
): PartialPatch | undefined {
  if (!Value.Check(Partial, value)) return;
  const { completed, failed } = value;
  const expected = preview.diffs[completed.length]?.change;
  if (
    !expected ||
    !sameChange(failed.change, expected) ||
    !completed.every((change, index) => {
      const planned = preview.diffs[index]?.change;
      return planned !== undefined && sameChange(change, planned);
    })
  )
    return;

  const { change, step, destination_written } = failed;
  if (
    destination_written !== (step === "move_source") ||
    (!completed.length && !destination_written)
  )
    return;
  if (failed.path !== undefined) {
    // A move can fail while revalidating the source before writing its destination.
    const matches =
      change.kind === "moved"
        ? failed.path === change.from ||
          (step === "move_destination" && failed.path === change.path)
        : failed.path === change.path;
    if (!matches) return;
  }
  switch (change.kind) {
    case "created_directory":
      return step === "create_directory" ? value : undefined;
    case "added":
    case "updated":
      return step === "write" ? value : undefined;
    case "deleted":
      return step === "delete" ? value : undefined;
    case "moved":
      return step === "move_destination" || step === "move_source"
        ? value
        : undefined;
  }
}
