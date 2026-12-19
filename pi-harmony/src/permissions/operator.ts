import { notifyOperator, selectOption } from "../tui/host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GrantEntry } from "./schema.ts";
import { grantStore } from "./store.ts";
import type { CommandRoute } from "../commands/router.ts";
import { approvalPreferences, permissive } from "../preferences/operator.ts";
import { reviewChoice } from "../interaction/review.ts";

type StandingDecision = "once" | "remember" | "saved";
type StandingCategory =
  | keyof ReturnType<typeof approvalPreferences>["low_risk"]
  | "external_read"
  | "terminal_exec";

export function standingEnabled(
  ctx: ExtensionContext,
  category: StandingCategory,
): boolean {
  if (category === "external_read") return permissive(ctx, "read");
  if (category === "terminal_exec") return permissive(ctx, "terminal");
  return approvalPreferences(ctx).low_risk[category];
}

const ALWAYS = "Always allow this exact scope";

export function useStanding(
  ctx: ExtensionContext,
  category: StandingCategory,
  grant?: GrantEntry,
): boolean {
  if (
    !ctx.hasUI ||
    !standingEnabled(ctx, category) ||
    !grant ||
    ctx.signal?.aborted
  )
    return false;
  try {
    return grantStore().has(grant.key);
  } catch {
    notifyOperator(
      ctx.ui,
      "Saved Harmony permissions unavailable. A fresh approval is required.",
      "warning",
    );
    return false;
  }
}

export function saveStanding(
  ctx: ExtensionContext,
  category: StandingCategory,
  grant?: GrantEntry,
): void {
  if (
    !ctx.hasUI ||
    !standingEnabled(ctx, category) ||
    !grant ||
    ctx.signal?.aborted
  )
    return;
  try {
    grantStore().save(grant.key, grant.label);
    notifyOperator(
      ctx.ui,
      "Harmony permission saved. Revoke it with /harmony permissions revoke.",
      "info",
    );
  } catch {
    notifyOperator(
      ctx.ui,
      "Harmony could not save that permission. This approval was used once.",
      "warning",
    );
  }
}

export async function decideStanding(
  ctx: ExtensionContext,
  title: string,
  detail: string,
  once: string,
  category: StandingCategory,
  signal?: AbortSignal,
  grant?: GrantEntry,
  review: typeof reviewChoice = reviewChoice,
): Promise<StandingDecision | undefined> {
  if (signal?.aborted || ctx.signal?.aborted) return undefined;
  if (useStanding(ctx, category, grant)) return "saved";
  return await review(
    ctx,
    title,
    detail,
    once,
    signal,
    undefined,
    grant && standingEnabled(ctx, category) ? ALWAYS : undefined,
  );
}

function permissionLabels(entries: readonly GrantEntry[]): string[] {
  return entries.map((entry, index) => {
    const chars = Array.from(entry.label);
    return `${index + 1}. ${chars.slice(0, 100).join("")}${chars.length > 100 ? "…" : ""}`;
  });
}

export function permissionCommands(): CommandRoute[] {
  return [
    {
      group: "permissions",
      action: "list",
      description: "List saved Harmony permissions without changing them.",
      menu: () => ({ label: "Saved approvals", stayOpen: true }),
      async run(ctx) {
        try {
          const labels = permissionLabels(grantStore().list());
          if (!labels.length)
            notifyOperator(ctx.ui, "No saved Harmony permissions.", "info");
          else
            await reviewChoice(
              ctx,
              "Saved Harmony permissions",
              labels.join("\n"),
              "Done",
              ctx.signal,
            );
        } catch {
          notifyOperator(
            ctx.ui,
            "Saved Harmony permissions could not be listed safely.",
            "warning",
          );
        }
      },
    },
    {
      group: "permissions",
      action: "revoke",
      description: "Select a saved permission and confirm revocation.",
      menu: () => ({ label: "Revoke a saved approval", stayOpen: true }),
      async run(ctx) {
        try {
          const store = grantStore();
          const entries = store.list();
          if (!entries.length) {
            notifyOperator(ctx.ui, "No saved Harmony permissions.", "info");
            return;
          }
          const labels = permissionLabels(entries);
          const chosen = await selectOption(
            ctx.ui,
            "Saved Harmony permissions: select one to review for revocation",
            ["Close", ...labels],
          );
          const entry = entries[labels.indexOf(chosen ?? "")];
          if (!entry) return;
          const decision = await reviewChoice(
            ctx,
            "Revoke this saved Harmony permission?",
            entry.label,
            "Revoke",
          );
          if (decision === "once" && !ctx.signal?.aborted) {
            const removed = store.revoke(entry.key);
            notifyOperator(
              ctx.ui,
              removed
                ? "Harmony permission revoked."
                : "That permission was already removed.",
              "info",
            );
          }
        } catch {
          notifyOperator(
            ctx.ui,
            "Saved Harmony permissions could not be managed safely.",
            "warning",
          );
        }
      },
    },
  ];
}
