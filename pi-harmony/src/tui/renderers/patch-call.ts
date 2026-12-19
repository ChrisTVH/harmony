import { quotedField } from "../../interaction/quote.ts";
import { renderDiffs } from "../../patch/presentation.ts";
import type { PatchPreview } from "../../patch/schema.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";

const Arguments = Type.Object({
  patchText: Type.String({ maxLength: 65_536 }),
});
const directives = [
  ["*** Add File: ", "Add"],
  ["*** Update File: ", "Update"],
  ["*** Delete File: ", "Delete"],
] as const;

interface PatchCallPreview {
  render(width: number): string[];
  invalidate(): void;
}

/** Render only model-supplied directive counts; no workspace reads or parsed operations. */
export function previewPatchCall(
  args: unknown,
  complete: boolean,
): PatchCallPreview {
  const lines = [
    complete
      ? "Patch proposal (not a write receipt)"
      : "Receiving patch proposal (unverified)",
  ];
  if (
    Value.Check(Arguments, args) &&
    Buffer.byteLength(args.patchText) <= 65_536
  ) {
    const directivesSeen = args.patchText.split("\n");
    if (!complete) directivesSeen.pop(); // The final line can still be incomplete.
    if (directivesSeen.shift()?.replace(/\r$/u, "") === "*** Begin Patch") {
      const counts = new Map<string, number>();
      for (const line of directivesSeen) {
        if (line.replace(/\r$/u, "") === "*** End Patch") break;
        const directive = directives.find(
          ([prefix]) =>
            line.startsWith(prefix) && line.slice(prefix.length).trim(),
        );
        if (directive)
          counts.set(directive[1], (counts.get(directive[1]) ?? 0) + 1);
      }
      if (counts.size)
        lines.push(
          [...counts].map(([label, count]) => `${label}: ${count}`).join(" / "),
        );
    }
  }
  return {
    render(width) {
      return width > 0 ? lines.map((line) => line.slice(0, width)) : [];
    },
    invalidate() {},
  };
}

/** Operator-facing context. The reviewed diff text is shared with the tool result. */
export function patchReviewBody(
  review: PatchPreview,
  mediated: boolean,
): string {
  const scope =
    review.confinement === "dedicated_tmpfs"
      ? "Verified boundary: dedicated temporary filesystem.\n"
      : "";
  return (
    scope +
    (mediated
      ? "One foreground Code Mode patch. No other operations are approved.\n"
      : "") +
    `Workspace: ${quotedField(review.workspace)}\n${renderDiffs(review.diffs)}`
  );
}
