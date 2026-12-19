import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandRoute } from "../../commands/router.ts";
import { quotedField } from "../../interaction/quote.ts";
import { confirmYesNo } from "../../tui/components/confirm-yes-no.ts";
import { confirmChoice, notifyOperator } from "../../tui/host/operator.ts";
import {
  NATIVE_CHILD_ID,
  quarantineOrphanJournal,
  reviewOrphanJournal,
} from "./orphan-journals.ts";
import {
  SESSION_DIRECTORY,
  SessionWritersBusy,
  withExclusiveRetention,
} from "../retention/lock.ts";

export function createOrphanCommands(home = homedir()) {
  const root = join(home, ...SESSION_DIRECTORY);
  let pending: AbortController | undefined;
  const routes: CommandRoute[] = [
    {
      group: "sessions",
      action: "quarantine-orphan",
      description:
        "Review and quarantine an abandoned native child journal by exact child ID.",
      argument: {
        usage: "<child ID>",
        required: true,
        valid: (id) => NATIVE_CHILD_ID.test(id),
      },
      async run(ctx, id) {
        if (
          !id ||
          !NATIVE_CHILD_ID.test(id) ||
          !ctx.hasUI ||
          !ctx.isIdle() ||
          ctx.signal?.aborted ||
          pending
        )
          return;
        const owner = ctx.sessionManager;
        const file = owner.getSessionFile(),
          active = owner.getSessionId(),
          leaf = owner.getLeafId(),
          cwd = ctx.cwd;
        if (
          !file ||
          !leaf ||
          owner.getCwd() !== cwd ||
          owner.getSessionDir() !== root ||
          dirname(file) !== root
        ) {
          notifyOperator(
            ctx.ui,
            "Orphan quarantine requires a saved session in this Harmony project.",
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
          owner.getSessionFile() === file &&
          owner.getSessionId() === active &&
          owner.getLeafId() === leaf &&
          owner.getSessionDir() === root &&
          owner.getCwd() === cwd &&
          ctx.cwd === cwd;
        const now = Date.now();
        try {
          const review = await withExclusiveRetention(home, () =>
            reviewOrphanJournal(home, cwd, id, now, current),
          );
          if (!current()) return;
          if (!review) {
            notifyOperator(
              ctx.ui,
              "No eligible orphan journal with that exact child ID was found in this project.",
              "warning",
            );
            return;
          }
          const fields = [
            { label: "Child ID", value: review.id },
            { label: "Missing parent", value: quotedField(review.parent) },
            { label: "Journal segments", value: String(review.files) },
            {
              label: "",
              value:
                "Move the original journal into private quarantine. No files will be permanently deleted.",
            },
          ];
          const title = "Quarantine this child journal?";
          const approved =
            ctx.mode === "tui"
              ? await confirmYesNo(ctx.ui, title, fields, signal)
              : await confirmChoice(
                  ctx.ui,
                  title,
                  fields
                    .map(({ label, value }) =>
                      label ? label + ": " + value : value,
                    )
                    .join("\n"),
                  { signal },
                );
          if (!approved || !current()) return;
          const result = await withExclusiveRetention(home, () =>
            quarantineOrphanJournal(home, review, now, current),
          );
          if (!current()) return;
          if (result === "done")
            notifyOperator(
              ctx.ui,
              "Child journal quarantined. No files were permanently deleted.",
              "info",
            );
          else if (result === "partial")
            notifyOperator(
              ctx.ui,
              "Child journal moved; disk sync could not be confirmed. Check quarantine before retrying.",
              "warning",
            );
          else
            notifyOperator(
              ctx.ui,
              "Child journal quarantine stopped because the reviewed state changed.",
              "warning",
            );
        } catch (error) {
          if (!current()) return;
          notifyOperator(
            ctx.ui,
            error instanceof SessionWritersBusy
              ? "Close other Harmony Pi windows before quarantining a child journal."
              : "Child journal quarantine could not be verified. Recent, referenced, or ambiguous data is left unchanged.",
            "warning",
          );
        } finally {
          controller.abort();
          if (pending === controller) pending = undefined;
        }
      },
    },
  ];
  return {
    routes,
    reset: () => {
      pending?.abort();
      pending = undefined;
    },
  };
}
