// Manual free-text capture for the verified project, not a model tool.
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  delegationWorkspace,
  sameWorkspace,
} from "../agents/delegation/workspace.ts";
import type { CommandRoute } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";
import { editText, inputText, notifyOperator } from "../tui/host/operator.ts";
import { projectRequest, type Launch } from "./client.ts";
import type { BindKnowledgeOperator } from "./cleanup.ts";

const Id = /^[a-z0-9][a-z0-9-]{0,39}(?![\s\S])/u;
const control = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const Receipt = Type.Object(
  {
    revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
    active_notes: Type.Integer({ minimum: 1, maximum: 200 }),
    near_capacity: Type.Boolean(),
  },
  { additionalProperties: false },
);

export function observationRoute(
  launch: Launch,
  bind: BindKnowledgeOperator,
): CommandRoute {
  return {
    group: "knowledge",
    action: "observe",
    description:
      "Review and save a technical observation as a local Notepad note, without prompting a model.",
    argument: {
      usage: "<note-id>",
      required: true,
      valid: (id) => Id.test(id),
    },
    async run(ctx, id) {
      if (!id || !Id.test(id)) return;
      const binding = bind(ctx);
      if (!binding?.current()) {
        notifyOperator(
          ctx.ui,
          "Open the verified project and wait for Pi to be idle before saving an observation.",
          "warning",
        );
        return;
      }
      const { scope, current, verifyRole } = binding;
      const check = async (signal = ctx.signal): Promise<void> => {
        signal?.throwIfAborted();
        if (!current()) throw new Error("Project Knowledge scope changed.");
        const live = await delegationWorkspace(
          ctx.cwd,
          signal ?? AbortSignal.timeout(5000),
        );
        await verifyRole();
        signal?.throwIfAborted();
        if (!current() || !sameWorkspace(live, scope))
          throw new Error("Project Knowledge scope changed.");
      };
      try {
        await check();
        const title = await inputText(
          ctx.ui,
          "Technical observation title (up to 160 characters)",
        );
        if (title === undefined) return;
        await check();
        if (
          typeof title !== "string" ||
          !title ||
          title.length > 160 ||
          title.trim() !== title ||
          control.test(title)
        ) {
          notifyOperator(
            ctx.ui,
            "Use a non-empty single-line title up to 160 characters.",
            "warning",
          );
          return;
        }
        const body = await editText(
          ctx.ui,
          "Technical observation (up to 3,000 characters; no credentials or personal data)",
        );
        if (body === undefined) return;
        await check();
        if (
          typeof body !== "string" ||
          body.length > 3000 ||
          !body.trim() ||
          control.test(body.replace(/[\t\n]/gu, ""))
        ) {
          notifyOperator(
            ctx.ui,
            "Use non-empty observation text up to 3,000 characters.",
            "warning",
          );
          return;
        }
        const review = [
          "Project: " + quotedField(scope.root),
          "Create note:" + id + " · " + quotedField(title),
          "Visible to agents authorized to read this project's Knowledge. Not saved in personal Memory.",
          "Exact text (line breaks preserved; control characters escaped):",
          ...body.split("\n").map((line) => quotedField(line)),
        ].join("\n");
        if (
          (await reviewChoice(
            ctx,
            "Save this observation?",
            review,
            "Save observation",
            ctx.signal,
            check,
          )) !== "once"
        )
          return;
        await check();
        const confirmed = await projectRequest(
          launch,
          scope,
          "notepad",
          { action: "create", id, draft: { title, body } },
          ctx.signal,
        );
        if (!Value.Check(Receipt, confirmed)) {
          throw new MutationOutcomeUnknown(
            "Check the original project before retrying.",
          );
        }
        try {
          await check();
        } catch {
          throw new MutationOutcomeUnknown(
            "Check the original project for the saved observation.",
          );
        }
        const warning = confirmed.near_capacity
          ? ` Notepad has ${confirmed.active_notes}/200 active notes.`
          : "";
        notifyOperator(
          ctx.ui,
          `Observation saved as note:${id}.${warning}`,
          "info",
        );
      } catch (error) {
        const code = error instanceof HarmonyError ? error.code : undefined;
        const message =
          error instanceof MutationOutcomeUnknown ||
          code === "notepad_outcome_unknown"
            ? `Observation outcome is uncertain. Check note:${id} in the original project before retrying.`
            : code === "notepad_stale"
              ? "That note ID is already used. Nothing was overwritten."
              : code === "notepad_limit"
                ? "Notepad is full. No observation was saved."
                : "Observation unavailable. Check the verified project and Knowledge write permission.";
        notifyOperator(ctx.ui, message, "warning");
      }
    },
  };
}
