import { randomBytes } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { realpathSync, statSync } from "node:fs";
import { verifyNativeBinary } from "../../codemode/native-backend.ts";
import { withScriptScope } from "../../codemode/authority.ts";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import {
  parsePatchApplied,
  parsePatchPreview,
  parsePatchSyntax,
  syntaxErrorLine,
  type PatchPreview,
} from "../../patch/schema.ts";
import { HarmonyError, request } from "../../transport/request.ts";
import { notifyOperator } from "../../tui/host/operator.ts";
import { exactSecondaryPath, proposalText } from "./artifact.ts";
import type { ReviewRead } from "./job.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const MAX_DIFF_BYTES = 8 * 1024;

export function scopedSecondaryPatch(
  workspace: DelegationWorkspace,
  targets: readonly string[],
) {
  const root = process.env.HARMONY_APPLY_PATCH_ROOT;
  const mode = process.env.HARMONY_APPLY_PATCH_TRUSTED;
  const binary = process.env.HARMONY_BIN;
  if (
    !root ||
    workspace.cwd !== workspace.root ||
    (mode !== "1" && mode !== "tmpfs") ||
    !binary ||
    process.env.HARMONY_PATCH_RUSTFMT !== undefined
  )
    return;
  if (realpathSync(root) !== workspace.root) return;
  const binaryCurrent = verifyNativeBinary(binary);
  const paths = new Set(targets);
  let pending:
    | { ticket: string; patchText: string; path: string; plan: PatchPreview }
    | undefined;
  let attempted: string | undefined;
  let reviewed = false;

  const trust = (): void => {
    binaryCurrent();
    if (
      process.env.HARMONY_BIN !== binary ||
      process.env.HARMONY_APPLY_PATCH_ROOT !== root ||
      process.env.HARMONY_APPLY_PATCH_TRUSTED !== mode ||
      process.env.HARMONY_PATCH_RUSTFMT !== undefined ||
      realpathSync(root) !== workspace.root
    )
      throw new Error("The secondary patch workspace changed.");
    const current = statSync(workspace.root, { bigint: true });
    if (
      !current.isDirectory() ||
      current.dev.toString() !== workspace.root_identity[0] ||
      current.ino.toString() !== workspace.root_identity[1]
    )
      throw new Error("The secondary patch root changed.");
  };

  return {
    attempted: () => attempted,
    verify: trust,
    async execute(
      ctx: ExtensionContext,
      recipient: string,
      input: { patchText: string } | { revision: string },
      signal: AbortSignal,
      check: (path: string, signal: AbortSignal) => Promise<void>,
      pause: ReviewRead,
    ): Promise<object> {
      if (attempted) return { status: "patch_already_attempted" };
      const current = async (
        path: string,
        active: AbortSignal,
      ): Promise<void> => {
        active.throwIfAborted();
        await check(path, active);
        trust();
        active.throwIfAborted();
      };
      const send = (
        operation: string,
        params: object,
        active: AbortSignal,
        apply = false,
      ) =>
        withScriptScope(ctx.sessionManager, "secondary-patch", () =>
          request(
            operation,
            workspace.root,
            active,
            apply ? { lifecycle: "mutation", params } : { params },
          ),
        );
      trust();
      if ("patchText" in input) {
        pending = undefined;
        if (!proposalText(input.patchText)) return { status: "invalid_patch" };
        let syntax: ReturnType<typeof parsePatchSyntax>;
        try {
          syntax = parsePatchSyntax(
            await send(
              "patch.check_syntax",
              { patchText: input.patchText },
              signal,
            ),
          );
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof HarmonyError && error.code === "invalid_patch") {
            return {
              status: "invalid_patch",
              line: syntaxErrorLine(error.data) ?? null,
            };
          }
          throw error;
        }
        const { operations } = syntax;
        const op = operations[0];
        if (
          operations.length !== 1 ||
          op?.kind !== "update" ||
          !exactSecondaryPath(op.path) ||
          !paths.has(op.path)
        ) {
          return { status: "patch_outside_scope" };
        }
        await current(op.path, signal);
        const plan = parsePatchPreview(
          await send("patch.preview", { patchText: input.patchText }, signal),
          workspace.root,
          mode,
        );
        await current(op.path, signal);
        const diff = plan.diffs[0];
        if (
          plan.diffs.length !== 1 ||
          diff?.change.kind !== "updated" ||
          diff.change.path !== op.path ||
          Buffer.byteLength(diff.diff) > MAX_DIFF_BYTES
        )
          return { status: "unsupported_patch_preview" };
        // The backend approval binds the original file bytes. Keep it
        // private along with the diff and return only a job-local handle.
        const ticket = randomBytes(32).toString("hex");
        pending = { ticket, patchText: input.patchText, path: op.path, plan };
        return { status: "patch_prepared", path: op.path, revision: ticket };
      }
      if (reviewed) return { status: "patch_review_already_requested" };
      const held = pending;
      if (!held || held.ticket !== input.revision)
        return { status: "patch_revision_not_held" };
      pending = undefined;
      await current(held.path, signal);
      reviewed = true;
      const accepted = await pause((operator) =>
        reviewChoice(
          ctx,
          "Apply this secondary's patch?",
          [
            "Secondary: " + quotedField(recipient),
            "Project: " + quotedField(workspace.root),
            "Path: " + quotedField(held.path),
            "Exact diff (JSON-escaped): " +
              quotedField(held.plan.diffs[0]!.diff),
          ].join("\n"),
          "Apply this exact secondary patch",
          operator,
          (active) => current(held.path, active),
        ),
      );
      await current(held.path, signal);
      if (accepted !== "once") return { status: "patch_declined" };
      attempted = held.path;
      try {
        const result = await send(
          "apply_patch",
          { patchText: held.patchText, approval: held.plan.approval },
          signal,
          true,
        );
        parsePatchApplied(result, held.plan);
      } catch (error) {
        if (
          error instanceof HarmonyError &&
          ["stale_plan", "context_mismatch", "ambiguous_context"].includes(
            error.code,
          )
        ) {
          await current(held.path, signal);
          notifyOperator(
            ctx.ui,
            "The secondary patch is stale. No files were changed by the patch.",
            "warning",
          );
          return { status: "patch_stale" };
        }
        // Do not turn an uncertain mutation into another model-call opportunity.
        notifyOperator(
          ctx.ui,
          "Secondary Patch could not confirm application. Inspect the reviewed file before retrying.",
          "warning",
        );
        throw new Error(
          "Secondary Patch application did not confirm success.",
          { cause: error },
        );
      }
      notifyOperator(
        ctx.ui,
        "Applied the reviewed secondary patch to " +
          quotedField(held.path) +
          ".",
        "info",
      );
      await current(held.path, signal);
      return { status: "patch_applied", path: held.path };
    },
  };
}
