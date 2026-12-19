import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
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
import { notifyOperator } from "../tui/host/operator.ts";
import { projectRequest, type Launch } from "./client.ts";
import type { BindKnowledgeOperator } from "./cleanup.ts";

const resource = /^(?:note|task|plan):[a-z0-9][a-z0-9-]{0,39}(?![\s\S])/u;
const cursor = /^a[a-f0-9]{64}(?![\s\S])/u;
const Resource = Type.String({ pattern: resource.source });
const Date = Type.Union([
  Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}(?![\\s\\S])" }),
  Type.Null(),
]);
const Revision = Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" });
const Page = Type.Object({
  items: Type.Array(Type.Object({ resource: Resource, archived_utc: Date }), {
    maxItems: 16,
  }),
  next_after: Type.Union([
    Resource,
    Type.String({ pattern: cursor.source }),
    Type.Null(),
  ]),
});
const Review = Type.Object({
  preview: Type.Object({
    resource: Resource,
    revision: Revision,
    title: Type.String({ minLength: 1, maxLength: 160 }),
    archived_utc: Date,
    linked_plan: Type.Union([Resource, Type.Null()]),
    retirement_reason: Type.Optional(
      Type.Union([
        Type.String({
          pattern: "^(?:obsolete|duplicate|superseded|closed|rejected)$",
        }),
        Type.Null(),
      ]),
    ),
    replacement: Type.Optional(Type.Union([Resource, Type.Null()])),
  }),
  token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
});
const Receipt = Type.Object({ restored: Resource, revision: Revision });

export function archiveRoutes(
  launch: Launch,
  bind: BindKnowledgeOperator,
): CommandRoute[] {
  async function run(
    ctx: ExtensionCommandContext,
    mode: "list" | "restore",
    id?: string,
  ): Promise<void> {
    const binding = bind(ctx);
    if (!binding?.current()) {
      notifyOperator(
        ctx.ui,
        "Open the verified project and wait for Pi to be idle before reviewing archives.",
        "warning",
      );
      return;
    }
    const { scope, current, verifyRole } = binding;
    const check = async (signal?: AbortSignal): Promise<void> => {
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
      await check(ctx.signal);
      if (mode === "list") {
        const result = await projectRequest(
          launch,
          scope,
          "cleanup",
          { action: "list_archived", after: id },
          ctx.signal,
        );
        await check(ctx.signal);
        if (!Value.Check(Page, result))
          throw new Error("Invalid archive list.");
        const lines = result.items.map(
          (item) =>
            item.resource +
            " · " +
            (item.archived_utc ?? "archive date unknown"),
        );
        if (result.next_after)
          lines.push(
            "Next page: /harmony knowledge archives " + result.next_after,
          );
        notifyOperator(
          ctx.ui,
          lines.length
            ? lines.join("\n")
            : "No visible archived records on this page. You can restore a record by exact ID.",
          "info",
        );
        return;
      }
      if (!id || !resource.test(id)) return;
      const result = await projectRequest(
        launch,
        scope,
        "cleanup",
        { action: "preview_restore", resource: id },
        ctx.signal,
      );
      await check(ctx.signal);
      if (!Value.Check(Review, result) || result.preview.resource !== id)
        throw new Error("Invalid restore preview.");
      const preview = result.preview;
      const body = [
        "Project: " + quotedField(scope.root),
        id + " · " + quotedField(preview.title),
        "Archived: " + (preview.archived_utc ?? "unknown"),
        ...(preview.linked_plan ? ["Linked plan: " + preview.linked_plan] : []),
        ...(preview.retirement_reason
          ? ["Retirement reason: " + preview.retirement_reason]
          : []),
        ...(preview.replacement
          ? ["Replacement at retirement: " + preview.replacement]
          : []),
        "Return this record to active lists and search if its family has room. Its content and state will not change.",
      ].join("\n");
      if (
        (await reviewChoice(
          ctx,
          "Restore this Knowledge record?",
          body,
          "Restore reviewed record",
          ctx.signal,
          check,
        )) !== "once"
      )
        return;
      await check(ctx.signal);
      const saved = await projectRequest(
        launch,
        scope,
        "cleanup",
        { action: "restore", resource: id },
        ctx.signal,
        result.token,
      );
      if (!Value.Check(Receipt, saved) || saved.restored !== id || !current()) {
        throw new MutationOutcomeUnknown(
          "Inspect the record before retrying restoration.",
        );
      }
      notifyOperator(ctx.ui, `Restored ${id} to active Knowledge.`, "info");
    } catch (error) {
      const code = error instanceof HarmonyError ? error.code : undefined;
      const message =
        error instanceof MutationOutcomeUnknown ||
        code === "knowledge_outcome_unknown"
          ? "Restore outcome is uncertain. Inspect the original project before retrying."
          : code === "knowledge_stale"
            ? mode === "list"
              ? "The archive list changed. Restart /harmony knowledge archives."
              : "The archive changed. Run restore again to review its current state."
            : code === "knowledge_task_dependencies_changed"
              ? "A prerequisite is missing or no longer in the same plan. The task remains archived."
              : code === "knowledge_linked_plan_inactive"
                ? "Restore the linked plan before restoring this task."
                : code === "knowledge_limit"
                  ? "The active record family is full. Nothing was restored."
                  : code === "knowledge_missing"
                    ? "No matching archived Knowledge record."
                    : "Knowledge archive operation unavailable. Check the project, backend and permissions.";
      notifyOperator(ctx.ui, message, "warning");
    }
  }
  return [
    {
      group: "knowledge",
      action: "archives",
      description: "List visible archived records in this project.",
      argument: {
        usage: "[after-kind:id|cursor]",
        valid: (value) => resource.test(value) || cursor.test(value),
      },
      run: (ctx, id) => run(ctx, "list", id),
    },
    {
      group: "knowledge",
      action: "restore",
      description: "Review and restore one exact archived record.",
      argument: {
        usage: "<kind:id>",
        required: true,
        valid: (value) => resource.test(value),
      },
      run: (ctx, id) => run(ctx, "restore", id),
    },
  ];
}
