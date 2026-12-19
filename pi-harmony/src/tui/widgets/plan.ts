import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { setTextWidget } from "../host/operator.ts";
import type { Step } from "../../plan/state.ts";

const symbols: Record<Step["status"], string> = {
  pending: "○",
  in_progress: "▸",
  completed: "✓",
  blocked: "!",
};

export function planLine(step: Step): string {
  return `${symbols[step.status]} [${step.id}] ${step.text}`;
}

export function widgetLines(steps: readonly Step[]): string[] | undefined {
  if (!steps.length) return undefined;
  const open = steps.filter((step) => step.status !== "completed");
  const visible = open.slice(0, 4);
  const lines = [
    `Plan · ${steps.length - open.length}/${steps.length} completed`,
    ...visible.map(planLine),
  ];
  if (open.length > visible.length)
    lines.push(`+${open.length - visible.length} more · /harmony plan show`);
  return lines;
}

const WIDGET = "harmony-plan";

export function showPlanWidget(
  ctx: ExtensionContext,
  plan: { steps: readonly Step[] },
): void {
  if (!ctx.hasUI) return;
  // A disconnected UI must not undo or obscure an already-saved plan.
  try {
    setTextWidget(ctx.ui, WIDGET, widgetLines(plan.steps));
  } catch {
    /* The plan is already saved, independently of the UI. */
  }
}

export function showInvalidPlanWidget(ctx: ExtensionContext): void {
  if (ctx.hasUI)
    setTextWidget(ctx.ui, WIDGET, [
      "Harmony plan unavailable: invalid session data",
    ]);
}
