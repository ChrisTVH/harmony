import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";
import { sidebarEnabled } from "../preferences/operator.ts";
import {
  bindAsideSource,
  observeAsideVisibility,
} from "../tui/aside/sources.ts";
import { projectRequest, type Launch } from "./client.ts";
import { knowledgeAsideFingerprint } from "./aside-fingerprint.ts";

const Count = Type.Integer({ minimum: 0, maximum: 11_200 });
const Overview = Type.Object(
  {
    plans: Type.Object(
      { draft: Count, approved: Count, revision_pending: Count },
      { additionalProperties: false },
    ),
    tasks: Type.Object(
      {
        pending: Count,
        in_progress: Count,
        completed: Count,
        cancelled: Count,
      },
      { additionalProperties: false },
    ),
    notes: Count,
    archived: Type.Object(
      { plans: Count, tasks: Count, notes: Count },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const quantity = (count: number, one: string, many = one + "s"): string =>
  count + " " + (count === 1 ? one : many);
const total = (values: Record<string, number>) =>
  Object.values(values).reduce((sum, value) => sum + value, 0);

/** Keep one short total per family ahead of the detail rows in a cramped sidebar. */
export function knowledgeOverviewRows(value: unknown): string[] {
  if (!Value.Check(Overview, value)) return [];
  const { plans, tasks, notes, archived } = value;
  if (total(plans) + total(tasks) + notes + total(archived) > 11_200) return [];
  const row: string[] = [];
  if (total(plans)) row.push(quantity(total(plans), "plan"));
  if (total(tasks)) row.push(quantity(total(tasks), "task"));
  if (notes) row.push(quantity(notes, "note"));
  const detail = (prefix: string, counts: readonly [number, string][]) => {
    const values = counts
      .filter(([count]) => count)
      .map(([count, state]) => count + " " + state);
    if (values.length) row.push(prefix + values.join(" · "));
  };
  detail("Plans: ", [[plans.approved, "approved"]]);
  detail("", [
    [plans.draft, "draft"],
    [plans.revision_pending, "in review"],
  ]);
  detail("", [
    [tasks.in_progress, "in progress"],
    [tasks.pending, "todo"],
  ]);
  detail("", [
    [tasks.completed, "done"],
    [tasks.cancelled, "cancelled"],
  ]);
  const archives = [
    ...(archived.plans ? ["P" + archived.plans] : []),
    ...(archived.tasks ? ["T" + archived.tasks] : []),
    ...(archived.notes ? ["N" + archived.notes] : []),
  ];
  if (archives.length) {
    const count = total(archived);
    const only = archived.plans ? "plan" : archived.tasks ? "task" : "note";
    row.push(
      "Archived: " +
        (archives.length === 1 ? quantity(count, only) : archives.join(" ")),
    );
  }
  return row;
}

const REFRESH_MS = 8_000;
const REVALIDATE_MS = 60_000;
interface Visibility {
  context: ExtensionContext;
  owner: ExtensionContext["sessionManager"];
  session: string;
  cwd: string;
}

export function bindKnowledgeAside(
  pi: ExtensionAPI,
  launch: Launch,
  getScope: (ctx: ExtensionContext) => DelegationWorkspace | undefined,
  verifyRole: () => Promise<void>,
) {
  let visible: Visibility | undefined;
  let cache:
    | {
        view: Visibility;
        scope: DelegationWorkspace;
        stamp: string;
        checked: number;
        rows: string[];
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: AbortController | undefined;
  let dirty = false;
  let generation = 0;
  function invalidate(): void {
    generation++;
    cache = undefined;
    dirty = false;
    pending?.abort();
    clearTimeout(timer);
    timer = undefined;
  }
  function same(ctx: ExtensionContext, view: Visibility): boolean {
    return (
      ctx.mode === "tui" &&
      ctx.hasUI &&
      ctx.sessionManager === view.owner &&
      ctx.sessionManager.getSessionId() === view.session &&
      ctx.cwd === view.cwd
    );
  }
  function current(view: Visibility): boolean {
    return (
      visible === view &&
      same(view.context, view) &&
      sidebarEnabled(view.context)
    );
  }
  function schedule(wait = 0): void {
    if (!visible) return;
    clearTimeout(timer);
    if (wait === 0) dirty = true;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, wait);
    timer.unref();
  }
  async function refresh(): Promise<void> {
    const view = visible;
    if (!view || pending) return;
    const run = generation;
    const force = dirty;
    dirty = false;
    const controller = new AbortController();
    pending = controller;
    try {
      if (!current(view)) return;
      const scope = getScope(view.context);
      if (!scope) return;
      const live = () =>
        !controller.signal.aborted &&
        generation === run &&
        current(view) &&
        getScope(view.context) === scope;
      await verifyRole();
      const stamp = await knowledgeAsideFingerprint(scope);
      if (!live()) return;
      if (
        !force &&
        cache?.view === view &&
        cache.scope === scope &&
        cache.stamp === stamp &&
        performance.now() - cache.checked < REVALIDATE_MS
      )
        return;
      const value = await projectRequest(
        launch,
        scope,
        "overview",
        { action: "overview" },
        controller.signal,
      );
      await verifyRole();
      const after = await knowledgeAsideFingerprint(scope);
      if (live())
        cache =
          after === stamp
            ? {
                view,
                scope,
                stamp: after,
                checked: performance.now(),
                rows: knowledgeOverviewRows(value),
              }
            : undefined;
    } catch {
      if (generation === run) cache = undefined;
    } finally {
      if (pending === controller) pending = undefined;
      if (visible) schedule(dirty ? 0 : REFRESH_MS);
    }
  }
  observeAsideVisibility(pi, (ctx, eligible) => {
    invalidate();
    visible =
      eligible && ctx.mode === "tui" && ctx.hasUI
        ? {
            context: ctx,
            owner: ctx.sessionManager,
            session: ctx.sessionManager.getSessionId(),
            cwd: ctx.cwd,
          }
        : undefined;
    schedule();
  });
  bindAsideSource(pi, "Knowledge", (ctx) => {
    const record = cache;
    return record && same(ctx, record.view) && getScope(ctx) === record.scope
      ? record.rows
      : [];
  });
  return {
    refresh() {
      schedule();
    },
    reset() {
      invalidate();
      schedule();
    },
    stop() {
      visible = undefined;
      invalidate();
    },
  };
}
