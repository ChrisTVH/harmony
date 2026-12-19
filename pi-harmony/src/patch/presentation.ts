import { quotedField } from "../interaction/quote.ts";
import type { PatchChange, PatchPreview } from "./schema.ts";

export function summarizeChange(change: PatchChange): string {
  switch (change.kind) {
    case "created_directory":
      return `create directory ${quotedField(change.path)}`;
    case "moved":
      return `moved ${quotedField(change.from)} → ${quotedField(change.path)}`;
    case "added":
    case "updated":
    case "deleted":
      return `${change.kind} ${quotedField(change.path)}`;
  }
}

export function renderDiffs(diffs: PatchPreview["diffs"]): string {
  return diffs
    .map(({ change, diff }) => `${summarizeChange(change)}\n${diff}`)
    .join("\n")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
      char === "\n" ? "\n" : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
    );
}
