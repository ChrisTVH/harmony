import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  delegationWorkspace,
  sameWorkspace,
  type DelegationWorkspace,
} from "../agents/delegation/workspace.ts";
import type { CommandRoute } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { KnowledgeArchiveLimit, RetentionDays } from "../preferences/schema.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import {
  projectRequest,
  reviewedMaintenanceRequest,
  type Launch,
} from "./client.ts";

const Preview = Type.Object({
  token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
  preview: Type.Object({
    archives: Type.Array(
      Type.Object({
        kind: Type.Union([Type.Literal("task"), Type.Literal("plan")]),
        id: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])" }),
        reason: Type.Union([
          Type.Literal("terminal_task"),
          Type.Literal("inactive_draft"),
        ]),
        revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
      }),
      { maxItems: 1000 },
    ),
    timing: Type.Object({
      max_archived_records: Type.Optional(KnowledgeArchiveLimit),
      task_archive_after_days: RetentionDays,
      draft_archive_after_days: RetentionDays,
    }),
    note_capacity_warning: Type.Optional(
      Type.Integer({ minimum: 160, maximum: 200 }),
    ),
  }),
});
const ARCHIVE_FULL =
  "Knowledge archive capacity does not fit this operation. Restore an archive, explicitly purge an eligible archive, or raise the limit. Nothing was deleted.";
const Receipt = Type.Object({
  archived: Type.Integer({ minimum: 0, maximum: 1000 }),
});

const NoteArchiveArgument =
  /^archive:(note:[a-z0-9][a-z0-9-]{0,39})(?![\s\S])/u;
const NoteResource = Type.String({
  pattern: "^note:[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])",
});
const NoteRevision = Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" });
const NoteArchiveReview = Type.Object({
  preview: Type.Object({
    resource: NoteResource,
    revision: NoteRevision,
    title: Type.String({ minLength: 1, maxLength: 160 }),
  }),
  token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
});
const NoteArchiveReceipt = Type.Object({
  archived: NoteResource,
  revision: NoteRevision,
});

const RetireArgument =
  /^retire:((note|task):[a-z0-9][a-z0-9-]{0,39}):(obsolete|duplicate|superseded)(?::([a-z0-9][a-z0-9-]{0,39}))?(?![\s\S])/u;
const RetireResource = Type.String({
  pattern: "^(?:note|task):[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])",
});
const RetireReview = Type.Object({
  preview: Type.Object({
    resource: RetireResource,
    revision: NoteRevision,
    title: Type.String({ minLength: 1, maxLength: 160 }),
    reason: Type.Union([
      Type.Literal("obsolete"),
      Type.Literal("duplicate"),
      Type.Literal("superseded"),
    ]),
    replacement: Type.Union([RetireResource, Type.Null()]),
  }),
  token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
});
const RetireReceipt = Type.Object({
  archived: RetireResource,
  revision: NoteRevision,
});

const PurgeArgument =
  /^(purge-preview|purge-early|purge-group|purge)(?::(p[1-9][0-9]{0,18}|(?:note|task|plan):[a-z0-9][a-z0-9-]{0,39}))?(?![\s\S])/u;
const PurgeResource = Type.String({
  pattern: "^(?:note|task|plan):[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])",
});
const PurgeCursor = Type.String({ pattern: "^p[1-9][0-9]{0,18}(?![\\s\\S])" });
const PurgePage = Type.Object({
  items: Type.Array(
    Type.Object({
      resource: PurgeResource,
      baseline_revision: Type.Union([NoteRevision, Type.Null()]),
      revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
      archived_utc: Type.String({
        pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}(?![\\s\\S])",
      }),
    }),
    { maxItems: 501 },
  ),
  next_after: Type.Union([PurgeCursor, Type.Null()]),
  scan_limited: Type.Boolean(),
  purge_after_days: RetentionDays,
});

const ReadOnlyPurge = Type.Object(
  { preview: PurgePage },
  { additionalProperties: false },
);
const PurgeReceipt = Type.Object({
  purged: Type.Integer({ minimum: 1, maximum: 501 }),
  compacted: Type.Boolean(),
});

const StartupReceipt = Type.Object({
  archived: Receipt.properties.archived,
  note_capacity_warning: Type.Union([
    Type.Null(),
    Type.Integer({ minimum: 160, maximum: 200 }),
  ]),
});

export async function runStartupArchive(
  ctx: ExtensionContext,
  launch: Launch,
  scope: DelegationWorkspace,
  current: () => boolean,
): Promise<void> {
  try {
    const result = await projectRequest(
      launch,
      scope,
      "cleanup",
      { action: "startup_archive" },
      ctx.signal,
    );
    if (!current()) return;
    if (!Value.Check(StartupReceipt, result))
      throw new MutationOutcomeUnknown("Invalid startup archive receipt.");
    if (result.archived) {
      notifyOperator(
        ctx.ui,
        `Archived ${result.archived} Knowledge records on startup. Nothing was deleted.`,
        "info",
      );
    }
    if (result.note_capacity_warning !== null) {
      notifyOperator(
        ctx.ui,
        `Notepad: ${result.note_capacity_warning}/200 active; no notes were archived.`,
        "info",
      );
    }
  } catch (error) {
    if (!current()) return;
    if (
      error instanceof HarmonyError &&
      ["knowledge_denied", "knowledge_disabled", "permission_denied"].includes(
        error.code,
      )
    )
      return;
    if (
      error instanceof HarmonyError &&
      error.code === "knowledge_archive_full"
    ) {
      notifyOperator(ctx.ui, ARCHIVE_FULL, "warning");
      return;
    }
    const unknown =
      error instanceof MutationOutcomeUnknown ||
      (error instanceof HarmonyError &&
        error.code === "knowledge_outcome_unknown");
    notifyOperator(
      ctx.ui,
      unknown
        ? "Startup archive outcome is uncertain. Inspect the original project's archives before retrying."
        : "Startup archival was not applied. Use /harmony knowledge cleanup to review current records.",
      "warning",
    );
  }
}

export type BindKnowledgeOperator = (ctx: ExtensionCommandContext) =>
  | {
      scope: DelegationWorkspace;
      current(): boolean;
      verifyRole(): Promise<void>;
    }
  | undefined;

export function cleanupRoute(
  launch: Launch,
  bind: BindKnowledgeOperator,
): CommandRoute {
  return {
    group: "knowledge",
    action: "cleanup",
    description:
      "Review reversible archives or preview aged records for permanent purge.",
    argument: {
      usage:
        "[rebuild-search | archive:note:id | retire:kind:id:reason[:replacement-id] | purge-preview[:cursor] | purge[:cursor] | purge-early:kind:id | purge-group:plan:id]",
      valid: (value) => {
        if (value === "rebuild-search" || NoteArchiveArgument.test(value))
          return true;
        const retired = RetireArgument.exec(value);
        if (retired) return retired[3] === "obsolete" || !!retired[4];
        const match = PurgeArgument.exec(value);
        if (!match) return false;
        if (match[1] === "purge-early")
          return !!match[2] && Value.Check(PurgeResource, match[2]);
        if (match[1] === "purge-group")
          return match[2]?.startsWith("plan:") === true;
        return match[2] === undefined || Value.Check(PurgeCursor, match[2]);
      },
      choices: () => [
        {
          value: "rebuild-search",
          label: "rebuild-search",
          description:
            "Repair the active search index without changing records.",
        },
        {
          value: "purge-preview",
          label: "purge-preview",
          description: "Preview only. Does not delete records.",
        },
        {
          value: "purge",
          label: "purge",
          description: "Review one page and confirm permanent deletion.",
        },
      ],
    },
    async run(ctx, argument) {
      const binding = bind(ctx);
      if (!binding?.current()) {
        notifyOperator(
          ctx.ui,
          "Open the verified project and wait for Pi to be idle before cleaning up Knowledge.",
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
        if (argument === "rebuild-search") {
          const result = await reviewedMaintenanceRequest(
            launch,
            scope,
            { action: "rebuild_search" },
            ctx.signal,
            async (preview) => {
              await check(ctx.signal);
              if (
                !Value.Check(
                  Type.Object(
                    { operation: Type.Literal("rebuild_search") },
                    { additionalProperties: false },
                  ),
                  preview,
                )
              ) {
                throw new Error("Invalid Knowledge search repair review.");
              }
              const summary = [
                "Project: " + quotedField(scope.root),
                "Rebuild and verify search from active notes, tasks and plans.",
                "Archived records stay out of search. Records and revisions will not change.",
              ].join("\n");
              if (
                (await reviewChoice(
                  ctx,
                  "Repair the Knowledge search index?",
                  summary,
                  "Rebuild the search index",
                  ctx.signal,
                  check,
                )) !== "once"
              )
                return false;
              await check(ctx.signal);
              return true;
            },
          );
          if (result === undefined) return;
          if (
            !Value.Check(
              Type.Object({ rebuilt: Type.Literal(true) }),
              result,
            ) ||
            !current()
          ) {
            throw new MutationOutcomeUnknown(
              "Check search in the original project before retrying.",
            );
          }
          notifyOperator(
            ctx.ui,
            "Knowledge search index rebuilt and verified. No records changed.",
            "info",
          );
          return;
        }
        const retired = argument && RetireArgument.exec(argument);
        if (retired) {
          const [, resource, kind, reason, next] = retired;
          const replacement = next ? `${kind}:${next}` : null;
          const params = { resource, reason, replacement };
          const result = await projectRequest(
            launch,
            scope,
            "cleanup",
            { action: "preview_retire", ...params },
            ctx.signal,
          );
          await check(ctx.signal);
          if (
            !Value.Check(RetireReview, result) ||
            result.preview.resource !== resource ||
            result.preview.reason !== reason ||
            result.preview.replacement !== replacement
          ) {
            throw new Error("Invalid Knowledge retirement review.");
          }
          const review = [
            "Project: " + quotedField(scope.root),
            `${resource} · ${quotedField(result.preview.title)}`,
            "Reason: " + reason,
            ...(replacement ? ["Replacement: " + replacement] : []),
            "This record leaves active lists, search and new context. It can be restored.",
            "Dependencies are not rewritten. Nothing will be deleted.",
          ].join("\n");
          if (
            (await reviewChoice(
              ctx,
              "Retire this Knowledge record?",
              review,
              "Retire the reviewed record",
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
            { action: "apply_retire", ...params },
            ctx.signal,
            result.token,
          );
          if (
            !Value.Check(RetireReceipt, saved) ||
            saved.archived !== resource ||
            !current()
          ) {
            throw new MutationOutcomeUnknown(
              "Inspect the original project's archives before retrying.",
            );
          }
          notifyOperator(
            ctx.ui,
            `Retired ${resource}. The record can be restored.`,
            "info",
          );
          return;
        }
        const noteId = argument
          ? NoteArchiveArgument.exec(argument)?.[1]
          : undefined;
        if (noteId) {
          const result = await projectRequest(
            launch,
            scope,
            "cleanup",
            { action: "preview_archive_note", resource: noteId },
            ctx.signal,
          );
          await check(ctx.signal);
          if (
            !Value.Check(NoteArchiveReview, result) ||
            result.preview.resource !== noteId
          ) {
            throw new Error("Invalid note archive preview.");
          }
          const review = [
            "Project: " + quotedField(scope.root),
            `Note: ${noteId} · ${quotedField(result.preview.title)}`,
            "This note will leave active lists and search. You can restore it later.",
            "Nothing will be deleted.",
          ].join("\n");
          if (
            (await reviewChoice(
              ctx,
              "Archive this Knowledge note?",
              review,
              "Archive the reviewed note",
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
            { action: "apply_archive_note", resource: noteId },
            ctx.signal,
            result.token,
          );
          if (
            !Value.Check(NoteArchiveReceipt, saved) ||
            saved.archived !== noteId ||
            !current()
          ) {
            throw new MutationOutcomeUnknown(
              "Inspect the original project's archives before retrying.",
            );
          }
          notifyOperator(
            ctx.ui,
            `Archived ${noteId}. The note can be restored.`,
            "info",
          );
          return;
        }
        if (argument) {
          const selected = PurgeArgument.exec(argument);
          if (!selected) return;
          const [, mode, target] = selected;
          const readOnly = mode === "purge-preview";
          const early = mode === "purge-early";
          const group = mode === "purge-group";
          if ((early || group) && !target) return;
          const request = group
            ? { action: "preview_group_purge", resource: target }
            : early
              ? { action: "preview_early_purge", resource: target }
              : { action: "preview_purge", after: target };
          let reviewedCount = 0;
          const inspect = async (page: unknown): Promise<boolean> => {
            await check(ctx.signal);
            if (!Value.Check(PurgePage, page))
              throw new Error("Invalid purge preview.");
            if (
              early &&
              (page.next_after !== null ||
                page.scan_limited ||
                page.items.length > 1 ||
                (page.items.length === 1 && page.items[0]?.resource !== target))
            )
              throw new Error("Invalid early purge target.");
            if (
              group &&
              (page.next_after !== null ||
                page.scan_limited ||
                (page.items.length > 0 &&
                  (page.items.length < 2 ||
                    page.items[0]?.resource !== target ||
                    page.items
                      .slice(1)
                      .some((item) => !item.resource.startsWith("task:")) ||
                    new Set(page.items.map((item) => item.resource)).size !==
                      page.items.length)))
            ) {
              throw new Error("Invalid purge group.");
            }
            if (!early && !group && page.items.length > 16)
              throw new Error("Invalid purge page size.");
            const lines = [
              "Project: " + quotedField(scope.root),
              `Recovery window: ${page.purge_after_days} days from archival.`,
              ...(page.items.length
                ? page.items.flatMap((item) => [
                    `${item.resource} · archived ${item.archived_utc} UTC`,
                    ...(item.baseline_revision !== null
                      ? ["  Its approved version will also be deleted."]
                      : []),
                  ])
                : [
                    page.scan_limited
                      ? "No visible candidates in the scanned range."
                      : "No eligible records on this page.",
                  ]),
              ...(page.scan_limited
                ? [
                    "The scan reached its limit; this is not a complete inventory.",
                  ]
                : []),
              ...(page.next_after
                ? [
                    `Next page: /harmony knowledge cleanup ${mode}:${page.next_after}`,
                  ]
                : []),
            ];
            if ((early || group) && page.items.length === 0) {
              notifyOperator(
                ctx.ui,
                group
                  ? "The whole plan group is not eligible. Nothing was deleted."
                  : "This archive is not eligible for early purge. Nothing was deleted.",
                "info",
              );
              return false;
            }
            if (readOnly || !page.items.length) {
              notifyOperator(
                ctx.ui,
                [
                  "Purge preview · Read only",
                  "Nothing was deleted. This preview does not authorize deletion.",
                  ...lines,
                ].join("\n"),
                "info",
              );
              return false;
            }
            const warning = early
              ? [
                  `Early purge skips the ${page.purge_after_days}-day recovery window.`,
                  "This cannot be undone.",
                ]
              : group
                ? [
                    "This cannot be undone. The archived plan and tasks are one group.",
                  ]
                : [
                    "This cannot be undone. Only the records below will be deleted.",
                  ];
            const title = group
              ? "Confirm permanent plan group purge"
              : early
                ? "Confirm early Knowledge purge"
                : "Confirm permanent Knowledge purge";
            const label = group
              ? "Permanently delete reviewed plan group"
              : early
                ? "Permanently delete selected record early"
                : "Permanently delete reviewed records";
            if (
              (await reviewChoice(
                ctx,
                title,
                [...warning, ...lines].join("\n"),
                label,
                ctx.signal,
                check,
              )) !== "once"
            )
              return false;
            await check(ctx.signal);
            reviewedCount = page.items.length;
            return true;
          };
          if (readOnly) {
            const result = await projectRequest(
              launch,
              scope,
              "cleanup",
              request,
              ctx.signal,
            );
            if (!Value.Check(ReadOnlyPurge, result))
              throw new Error("Invalid purge preview.");
            await inspect(result.preview);
            return;
          }
          const receipt = await reviewedMaintenanceRequest(
            launch,
            scope,
            request,
            ctx.signal,
            inspect,
          );
          if (receipt === undefined) return;
          if (
            !Value.Check(PurgeReceipt, receipt) ||
            receipt.purged !== reviewedCount ||
            !current()
          ) {
            throw new MutationOutcomeUnknown(
              "Inspect the original project's archives before retrying.",
            );
          }
          notifyOperator(
            ctx.ui,
            `Permanently deleted ${receipt.purged} archived Knowledge records. ` +
              (receipt.compacted
                ? "SQLite compacted."
                : "SQLite compaction deferred."),
            "info",
          );
          return;
        }
        const result = await projectRequest(
          launch,
          scope,
          "cleanup",
          { action: "preview" },
          ctx.signal,
        );
        await check(ctx.signal);
        if (!Value.Check(Preview, result))
          throw new Error("Invalid cleanup preview.");
        const {
          archives,
          timing,
          note_capacity_warning: count,
        } = result.preview;
        const note =
          count === undefined
            ? ""
            : ` Notepad: ${count}/200 active; no notes will be archived.`;
        if (archives.length === 0) {
          notifyOperator(
            ctx.ui,
            "No Knowledge records are due for archival." + note,
            "info",
          );
          return;
        }
        const tasks = archives.filter((row) => row.kind === "task");
        const plans = archives.filter((row) => row.kind === "plan");
        const summary = [
          "Project: " + quotedField(scope.root),
          "Archive is reversible. No records will be deleted.",
          ...(timing.max_archived_records === undefined
            ? []
            : [`Project archive cap: ${timing.max_archived_records} records.`]),
          ...(note ? [note.trim()] : []),
          ...(tasks.length
            ? [
                `Tasks (${tasks.length}) · completed or cancelled for at least ${timing.task_archive_after_days} days`,
                ...tasks.map((row) => `task:${row.id}`),
              ]
            : []),
          ...(plans.length
            ? [
                `Plans (${plans.length}) · unapproved drafts inactive for at least ${timing.draft_archive_after_days} days, without active tasks`,
                ...plans.map((row) => `plan:${row.id}`),
              ]
            : []),
        ].join("\n");
        if (
          (await reviewChoice(
            ctx,
            "Review Knowledge cleanup",
            summary,
            "Archive reviewed records",
            ctx.signal,
            check,
          )) !== "once"
        )
          return;
        await check(ctx.signal);
        const applied = await projectRequest(
          launch,
          scope,
          "cleanup",
          { action: "apply" },
          ctx.signal,
          result.token,
        );
        if (
          !Value.Check(Receipt, applied) ||
          applied.archived !== archives.length ||
          !current()
        ) {
          throw new MutationOutcomeUnknown(
            "Review archived records before retrying cleanup.",
          );
        }
        notifyOperator(
          ctx.ui,
          `Archived ${applied.archived} Knowledge records. Nothing was deleted.`,
          "info",
        );
      } catch (error) {
        if (
          error instanceof HarmonyError &&
          error.code === "knowledge_archive_full"
        ) {
          notifyOperator(ctx.ui, ARCHIVE_FULL, "warning");
          return;
        }
        if (argument === "rebuild-search") {
          const code = error instanceof HarmonyError ? error.code : undefined;
          const message =
            error instanceof MutationOutcomeUnknown ||
            code === "knowledge_outcome_unknown"
              ? "Repair outcome is uncertain. Check search in the original project before retrying."
              : code === "knowledge_missing"
                ? "There is no Knowledge database to repair in this project."
                : code === "knowledge_stale"
                  ? "The Knowledge database changed. Run search repair again to review it."
                  : "Knowledge search repair unavailable. Check the project, backend and rebuild permission.";
          notifyOperator(ctx.ui, message, "warning");
          return;
        }
        if (argument && NoteArchiveArgument.test(argument)) {
          const code = error instanceof HarmonyError ? error.code : undefined;
          notifyOperator(
            ctx.ui,
            error instanceof MutationOutcomeUnknown ||
              code === "knowledge_outcome_unknown"
              ? "Note archive outcome is uncertain. Inspect the original project's archives before retrying."
              : code === "knowledge_stale" || code === "knowledge_missing"
                ? "The active note changed or is missing. Nothing was archived."
                : "Note archive unavailable. Check the project, backend and archive permission.",
            "warning",
          );
          return;
        }
        if (argument && RetireArgument.test(argument)) {
          const code = error instanceof HarmonyError ? error.code : undefined;
          const message =
            error instanceof MutationOutcomeUnknown ||
            code === "knowledge_outcome_unknown"
              ? "Retirement outcome is uncertain. Inspect the original project's archives before retrying."
              : code === "knowledge_stale" ||
                  code === "knowledge_evidence_stale" ||
                  code === "knowledge_missing"
                ? "The record or its replacement changed. Nothing was retired."
                : code === "knowledge_replacement_scope"
                  ? "Choose an active replacement in the same plan."
                  : "Knowledge retirement unavailable. Check the project, backend and permissions.";
          notifyOperator(ctx.ui, message, "warning");
          return;
        }

        if (argument) {
          const code = error instanceof HarmonyError ? error.code : undefined;
          const message =
            error instanceof MutationOutcomeUnknown ||
            code === "knowledge_outcome_unknown"
              ? "Purge outcome is uncertain. Inspect the original project's archives before retrying."
              : code === "knowledge_group_limit"
                ? "The plan exceeds the safe group purge limit. Nothing was deleted."
                : code === "knowledge_stale"
                  ? "The purge batch changed. Run the command again; nothing was deleted."
                  : "Knowledge purge unavailable. Check the project, backend and purge permission. Nothing was deleted.";
          notifyOperator(ctx.ui, message, "warning");
          return;
        }
        const message =
          error instanceof MutationOutcomeUnknown ||
          (error instanceof HarmonyError &&
            error.code === "knowledge_outcome_unknown")
            ? "Cleanup outcome is uncertain. Inspect the original project before retrying."
            : error instanceof HarmonyError && error.code === "knowledge_stale"
              ? "The cleanup preview changed. Run the command again to review current records."
              : "Knowledge cleanup was not applied. Check the project, backend and cleanup permissions.";
        notifyOperator(ctx.ui, message, "warning");
      }
    },
  };
}
