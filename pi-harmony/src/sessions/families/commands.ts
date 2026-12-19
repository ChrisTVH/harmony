import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../commands/router.ts";
import { quotedField } from "../../interaction/quote.ts";
import { confirmYesNo } from "../../tui/components/confirm-yes-no.ts";
import { confirmChoice, notifyOperator } from "../../tui/host/operator.ts";
import {
  archiveFamily,
  FamilyArchiveQuotaReached,
  purgeFamily,
  restoreFamily,
  reviewFamilyArchive,
  reviewStoredFamily,
} from "./retention.ts";
import { SESSION_ID_INPUT } from "../retention/files.ts";
import {
  SessionWritersBusy,
  withExclusiveRetention,
} from "../retention/lock.ts";

const actions = {
  "archive-family": {
    title: "Archive this session family?",
    description:
      "Archive an inactive parent and its verified descendants by exact parent ID.",
    effect:
      "Create a verified gzip archive of the parent and its verified descendants.",
    done: "Session family archived.",
  },
  "restore-family": {
    title: "Restore this session family?",
    description: "Restore a verified archived family by exact parent ID.",
    effect:
      "Restore the archived family without activating a session or replacing existing sessions.",
    done: "Session family restored. No session was activated.",
  },
  "purge-family": {
    title: "Permanently delete this archived family?",
    description: "Permanently remove an archived family by exact parent ID.",
    effect:
      "Permanently remove only this archived family. This cannot be undone.",
    done: "Archived session family permanently deleted.",
  },
} as const;
type Action = keyof typeof actions;
const dependencies = {
  archiveFamily,
  purgeFamily,
  restoreFamily,
  reviewFamilyArchive,
  reviewStoredFamily,
  withExclusiveRetention,
};

export function createFamilyCommands(home = homedir(), ops = dependencies) {
  const root = join(home, ".pi", "harmony", "sessions");
  let pending: AbortController | undefined;

  async function run(
    ctx: ExtensionCommandContext,
    action: Action,
    target: string | undefined,
  ) {
    if (
      !ctx.hasUI ||
      !ctx.isIdle() ||
      ctx.signal?.aborted ||
      pending ||
      !target ||
      !SESSION_ID_INPUT.test(target)
    )
      return;
    const owner = ctx.sessionManager;
    const id = owner.getSessionId(),
      file = owner.getSessionFile(),
      leaf = owner.getLeafId(),
      cwd = owner.getCwd();
    if (
      !file ||
      !leaf ||
      owner.getSessionDir() !== root ||
      dirname(file) !== root ||
      cwd !== ctx.cwd
    ) {
      notifyOperator(
        ctx.ui,
        "Family retention requires an active saved session in Harmony’s default directory.",
        "warning",
      );
      return;
    }
    if (target === id) {
      notifyOperator(
        ctx.ui,
        "The active parent cannot be changed. Open another session in this project first.",
        "warning",
      );
      return;
    }
    const controller = new AbortController();
    pending = controller;
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, controller.signal])
      : controller.signal;
    const current = () =>
      pending === controller &&
      !signal.aborted &&
      ctx.isIdle() &&
      ctx.sessionManager === owner &&
      owner.getSessionId() === id &&
      owner.getSessionFile() === file &&
      owner.getLeafId() === leaf &&
      owner.getSessionDir() === root &&
      owner.getCwd() === cwd &&
      ctx.cwd === cwd;
    const active = { id, filename: basename(file) };
    const details = actions[action];
    const execute =
      action === "archive-family"
        ? ops.archiveFamily
        : action === "restore-family"
          ? ops.restoreFamily
          : ops.purgeFamily;
    try {
      const review = await ops.withExclusiveRetention(home, async () => {
        if (!current()) return;
        return action === "archive-family"
          ? ops.reviewFamilyArchive(home, cwd, target, active)
          : ops.reviewStoredFamily(
              home,
              cwd,
              target,
              active,
              action === "restore-family",
            );
      });
      if (!current()) return;
      if (!review || review.id !== target || review.cwd !== cwd) {
        notifyOperator(
          ctx.ui,
          "No eligible verified session family with that exact parent ID was found in this project.",
          "warning",
        );
        return;
      }
      const fields = [
        { label: "Parent ID", value: review.id },
        { label: "Parent", value: quotedField(review.parentName) },
        { label: "Child sessions", value: String(review.children) },
        { label: "Files", value: String(review.files) },
        { label: "", value: details.effect },
      ];
      const approved =
        ctx.mode === "tui"
          ? await confirmYesNo(ctx.ui, details.title, fields, signal)
          : await confirmChoice(
              ctx.ui,
              details.title,
              fields
                .map(({ label, value }) =>
                  label ? label + ": " + value : value,
                )
                .join("\n"),
              { signal },
            );
      if (!approved || !current()) return;
      const result = await ops.withExclusiveRetention(home, () =>
        current()
          ? execute(home, review, active, current)
          : Promise.resolve("changed" as const),
      );
      if (!current()) return;
      if (result === "done") notifyOperator(ctx.ui, details.done, "info");
      else if (result === "changed")
        notifyOperator(
          ctx.ui,
          "Family retention stopped because its scope or reviewed files changed.",
          "warning",
        );
      else
        notifyOperator(
          ctx.ui,
          "Family retention did not complete. Check the current archive and session state before retrying.",
          "warning",
        );
    } catch (error) {
      if (!current()) return;
      notifyOperator(
        ctx.ui,
        error instanceof SessionWritersBusy
          ? "Close other Harmony Pi windows before changing a session family."
          : error instanceof FamilyArchiveQuotaReached
            ? "The family archive quota is full. No archive was removed; restore or explicitly purge a family to free a slot."
            : "The session-family operation could not be verified. Check its state before retrying.",
        "warning",
      );
    } finally {
      controller.abort();
      if (pending === controller) pending = undefined;
    }
  }

  const routes: CommandRoute[] = (Object.keys(actions) as Action[]).map(
    (action) => ({
      group: "sessions",
      action,
      description: actions[action].description,
      argument: {
        usage: "<ID>",
        required: true,
        valid: (value) => SESSION_ID_INPUT.test(value),
      },
      run: (ctx, id) => run(ctx, action, id),
    }),
  );
  return {
    routes,
    reset: () => {
      pending?.abort();
      pending = undefined;
    },
  };
}
