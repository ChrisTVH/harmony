import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { projectRequest, type Launch } from "./client.ts";

const Id = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])" });
const Revision = Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" });
const TaskState = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("cancelled"),
]);
const Replacement = Type.Object({
  id: Id,
  title: Type.String({ maxLength: 160 }),
  revision: Revision,
  approved_revision: Revision,
});
type ArchivePlan = { id: string; expected: string } & (
  | { action: "close" | "reject" }
  | { action: "supersede"; replacement: { id: string; expected: string } }
);
const Review = Type.Object({
  token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
  preview: Type.Object({
    transition: Type.Union([
      Type.Literal("close"),
      Type.Literal("reject"),
      Type.Literal("supersede"),
    ]),
    id: Id,
    title: Type.String({ maxLength: 160 }),
    revision: Revision,
    approved_revision: Type.Union([Revision, Type.Null()]),
    pending_revision: Type.Boolean(),
    replacement: Type.Union([Replacement, Type.Null()]),
    tasks: Type.Array(
      Type.Object({ id: Id, state: TaskState, revision: Revision }),
      { maxItems: 500 },
    ),
  }),
});

export async function reviewPlanArchive(
  ctx: ExtensionContext,
  launch: Launch,
  scope: DelegationWorkspace,
  plan: ArchivePlan,
  signal: AbortSignal | undefined,
  check: (signal?: AbortSignal) => Promise<void>,
): Promise<string | undefined> {
  await check(signal);
  const reply = await projectRequest(
    launch,
    scope,
    "plan",
    { ...plan, action: `${plan.action}_preview` },
    signal,
  );
  await check(signal);
  if (
    !Value.Check(Review, reply) ||
    reply.preview.transition !== plan.action ||
    (reply.preview.approved_revision !== null) !== (plan.action !== "reject") ||
    reply.preview.id !== plan.id ||
    reply.preview.revision !== plan.expected
  ) {
    throw new Error("Invalid plan archival preview.");
  }
  const { preview } = reply;
  const next = preview.replacement;
  if (
    plan.action === "supersede"
      ? !next ||
        next.id !== plan.replacement.id ||
        next.id === plan.id ||
        next.revision !== plan.replacement.expected
      : next !== null
  ) {
    throw new Error("Invalid replacement plan preview.");
  }
  const unfinished = preview.tasks.filter(
    (task) => task.state === "pending" || task.state === "in_progress",
  );
  const lines = [
    "Project: " + quotedField(scope.root),
    `Plan to archive: plan:${preview.id} · ${quotedField(preview.title)}`,
    ...(next
      ? [
          `Approved replacement: plan:${next.id} · ${quotedField(next.title)}`,
          `Approved revision: ${next.approved_revision}`,
          "The replacement stays active and unchanged. No tasks will be moved to it.",
        ]
      : []),
    `Archive this plan and all ${preview.tasks.length} active linked tasks. Nothing will be deleted.`,
    ...(plan.action !== "reject" && preview.pending_revision
      ? [
          "The pending revision will be archived, not approved. The approved baseline is preserved.",
        ]
      : []),
    ...(unfinished.length
      ? [
          `${unfinished.length} unfinished tasks will be archived without marking them completed or cancelled:`,
          ...unfinished.map(
            (task) => `task:${task.id} · ${task.state.replace("_", " ")}`,
          ),
        ]
      : ["No unfinished active linked tasks."]),
  ];
  if (plan.action === "reject") {
    lines.splice(
      2,
      0,
      "This draft has no approved baseline. Restoring it will return it as an unapproved draft.",
    );
  }
  const choices = {
    close: [
      "Close this approved project plan?",
      "Close and archive reviewed records",
    ],
    reject: [
      "Reject this project plan draft?",
      "Reject and archive reviewed records",
    ],
    supersede: [
      "Replace this approved project plan?",
      "Replace and archive reviewed records",
    ],
  } as const;
  const [question, confirm] = choices[plan.action];
  return (await reviewChoice(
    ctx,
    question,
    lines.join("\n"),
    confirm,
    signal,
    check,
  )) === "once"
    ? reply.token
    : undefined;
}
