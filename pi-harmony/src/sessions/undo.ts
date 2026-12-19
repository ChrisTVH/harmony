import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { protectLocalCommand } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { launchProfile, primaryScope } from "../permissions/primary-context.ts";
import { hasSnapshotState, snapshotSession } from "../patch/snapshot-scope.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import {
  HarmonyError,
  MutationOutcomeUnknown,
  requestPatchSnapshots,
} from "../transport/request.ts";

type UndoPreview =
  { status: "none" } | { status: "ready"; approval: string; paths: string[] };
function parsePreview(value: unknown): UndoPreview {
  if (!value || typeof value !== "object" || !("status" in value))
    throw new Error("Unverified Patch undo.");
  if (value.status === "none") return { status: "none" };
  if (
    value.status !== "ready" ||
    !("approval" in value) ||
    typeof value.approval !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.approval) ||
    !("paths" in value) ||
    !Array.isArray(value.paths) ||
    value.paths.length < 1 ||
    value.paths.length > 512 ||
    value.paths.some(
      (path) =>
        typeof path !== "string" || path.length === 0 || path.length > 512,
    )
  ) {
    throw new Error("Unverified Patch undo.");
  }
  return { status: "ready", approval: value.approval, paths: value.paths };
}

type FileResult = "skipped" | "undone" | "stop";
async function undoFiles(
  ctx: ExtensionCommandContext,
  turnId: string,
  current: () => boolean,
  authorized: () => boolean,
): Promise<FileResult> {
  const scope = snapshotSession(ctx);
  if (!scope) return "skipped";
  const signal = ctx.signal;
  const params = { sessionId: scope.sessionId, turnId };
  let writing = false;
  try {
    if (!(await hasSnapshotState(scope))) return current() ? "skipped" : "stop";
    if (!current()) return "stop";
    if (!authorized()) {
      notifyOperator(
        ctx.ui,
        "Reopen the original Harmony project and profile to undo its Patch changes.",
        "warning",
      );
      return "stop";
    }
    const preview = parsePreview(
      await requestPatchSnapshots(
        "patch.snapshot.preview",
        ctx.cwd,
        signal,
        params,
      ),
    );
    if (!current() || !authorized()) return "stop";
    if (preview.status === "none") return "skipped";
    const choice = await reviewChoice(
      ctx,
      "Undo these Patch changes?",
      "Workspace files to restore:\n" +
        preview.paths.map(quotedField).join("\n") +
        "\nFiles must still match the saved Patch result. Other effects and folders are not undone.",
      "Undo Patch changes",
      signal,
    );
    if (choice !== "once" || !current() || !authorized()) return "stop";
    writing = true;
    const outcome = await requestPatchSnapshots(
      "patch.snapshot.undo",
      ctx.cwd,
      signal,
      { ...params, approval: preview.approval },
    );
    if (
      !outcome ||
      typeof outcome !== "object" ||
      !("status" in outcome) ||
      outcome.status !== "undone"
    ) {
      throw new MutationOutcomeUnknown("Could not confirm Patch undo.");
    }
    return "undone";
  } catch (error) {
    const detail =
      error instanceof HarmonyError
        ? error.message
        : writing
          ? "Could not confirm the file changes. Inspect the workspace before retrying."
          : "Could not verify the saved Patch changes.";
    notifyOperator(
      ctx.ui,
      "Patch undo stopped. " + detail + " The conversation was not rewound.",
      "warning",
    );
    return "stop";
  }
}

/** The native tree transition updates Pi's context and retires Harmony's branch-scoped authority. */
export function registerSessionUndo(pi: ExtensionAPI): void {
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const authority = primaryScope(pi, launchProfile(rules), rules);
  protectLocalCommand(pi, "undo");
  pi.registerCommand("undo", {
    description: "Undo previous message and review recorded Patch changes.",
    async handler(input, ctx) {
      if (!ctx.hasUI) return;
      const notify = (text: string, level: "info" | "warning" = "info") =>
        notifyOperator(ctx.ui, text, level);
      if (input.trim()) {
        notify("Usage: /undo", "warning");
        return;
      }
      const ready = () =>
        ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.signal?.aborted;
      if (!ready()) {
        notify(
          "Wait for the active response and queued prompts before undoing.",
          "warning",
        );
        return;
      }
      const owner = ctx.sessionManager;
      const id = owner.getSessionId();
      const file = owner.getSessionFile();
      const cwd = ctx.cwd;
      const previousLeaf = owner.getLeafId();
      const target = owner
        .getBranch()
        .findLast(
          (entry) => entry.type === "message" && entry.message.role === "user",
        );
      if (
        !target ||
        target.type !== "message" ||
        target.message.role !== "user"
      ) {
        notify("Nothing to undo.");
        return;
      }
      const attachments =
        typeof target.message.content !== "string" &&
        target.message.content.some((part) => part.type !== "text");
      const sameSession = () =>
        ctx.sessionManager === owner &&
        owner.getSessionId() === id &&
        owner.getSessionFile() === file &&
        ctx.cwd === cwd;
      const current = () =>
        ready() && sameSession() && owner.getLeafId() === previousLeaf;
      const files = await undoFiles(
        ctx,
        target.id,
        current,
        () =>
          process.env.HARMONY_PERMISSION_RULES === rules &&
          authority.check(ctx),
      );
      if (files === "stop") return;
      const fileNotice =
        files === "undone"
          ? "Recorded Patch changes reverted."
          : "Files were not reverted.";
      if (!current()) {
        if (files === "undone")
          notify(
            fileNotice +
              " The session changed before its conversation could be rewound.",
            "warning",
          );
        return;
      }
      let moved: { cancelled: boolean };
      try {
        moved = await ctx.navigateTree(target.id, { summarize: false });
      } catch {
        notify(
          "Pi could not confirm the conversation rewind. " +
            fileNotice +
            " Inspect the session before retrying.",
          "warning",
        );
        return;
      }
      if (moved.cancelled || !sameSession()) {
        if (files === "undone")
          notify(fileNotice + " The conversation was not rewound.", "warning");
        return;
      }
      if (!ready() || owner.getLeafId() !== target.parentId) {
        notify(
          "The session changed during undo. Check the current branch. " +
            fileNotice,
          "warning",
        );
        return;
      }
      try {
        // Persist the active leaf without adding prompt content to the journal.
        pi.appendEntry("harmony-undo", { messageId: target.id, previousLeaf });
      } catch {
        notify(
          "The turn was hidden, but the new position could not be saved. " +
            fileNotice,
          "warning",
        );
        return;
      }
      notify(
        "Undid the last turn. " +
          fileNotice +
          " Use /tree to revisit the previous conversation." +
          (attachments ? " Attachments are still in the old branch." : ""),
      );
    },
  });
}
