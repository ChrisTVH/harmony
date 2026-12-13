import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ENTRY, MAX_STEPS, MAX_TEXT_BYTES, STATUSES, planLine, readPlan, sameSteps, validateSteps, widgetLines, type Plan } from "../src/plan/state.ts";

const WIDGET = "harmony-plan";
const StepSchema = Type.Object({
	id: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$", description: "A stable identifier for this step." }),
	text: Type.String({ minLength: 1, maxLength: MAX_TEXT_BYTES }),
	status: Type.Union(STATUSES.map(status => Type.Literal(status))),
}, { additionalProperties: false });

function show(ctx: ExtensionContext, plan: Plan): void {
	if (!ctx.hasUI) return;
	// A disconnected UI must not undo or obscure an already-saved plan.
	try { ctx.ui.setWidget(WIDGET, widgetLines(plan.steps)); } catch {}
}

function toolResult(plan: Plan, status: "current" | "updated" | "unchanged" | "stale") {
	const details = { status, ...plan };
	return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
}

export function registerPlan(pi: ExtensionAPI): void {
	const refresh = (_event: unknown, ctx: ExtensionContext) => {
		try { show(ctx, readPlan(ctx.sessionManager.getBranch())); }
		catch {
			if (ctx.hasUI) ctx.ui.setWidget(WIDGET, ["Harmony plan unavailable: invalid session data"]);
		}
	};
	pi.on("session_start", refresh);
	pi.on("session_tree", refresh);
	pi.registerCommand("harmony-plan", {
		description: "Show the current Harmony plan for this session branch.",
		async handler(_args, ctx) {
			if (!ctx.hasUI) return;
			const plan = readPlan(ctx.sessionManager.getBranch());
			if (!plan.steps.length) {
				ctx.ui.notify("No plan for this branch.", "info");
				return;
			}
			await ctx.ui.select("Harmony plan (read-only)", ["Close", ...plan.steps.map(planLine)], { blockedKind: "question" });
		},
	});
	pi.registerTool({
		name: "harmony_plan",
		label: "Harmony Plan",
		description: "Read or replace the plan for the current Pi session branch. List first; replace using the returned revision, or null if no plan exists. Use stable step IDs and mark at most one step in progress. An empty list clears the current plan. A stale result returns the latest plan; reconsider before retrying. The plan does not authorize or execute actions.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("replace")]),
			revision: Type.Optional(Type.Union([Type.Null(), Type.String({ minLength: 1, maxLength: 128 })])),
			steps: Type.Optional(Type.Array(StepSchema, { maxItems: MAX_STEPS })),
		}, { additionalProperties: false }),
		async execute(_id, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			const plan = readPlan(ctx.sessionManager.getBranch());
			if (params.action === "list") {
				if (params.revision !== undefined || params.steps !== undefined) throw new Error("List does not accept a revision or steps.");
				return toolResult(plan, "current");
			}
			if (params.action !== "replace" || params.revision === undefined || params.steps === undefined) {
				throw new Error("Replace requires the current revision and the complete step list.");
			}
			if (plan.revision !== params.revision) return toolResult(plan, "stale");
			const steps = validateSteps(params.steps);
			if (sameSteps(steps, plan.steps)) return toolResult(plan, "unchanged");
			// Check and append synchronously against the same branch, so concurrent
			// tool calls cannot commit two writes using the same revision.
			pi.appendEntry(ENTRY, { steps });
			const current = readPlan(ctx.sessionManager.getBranch());
			if (current.revision === plan.revision) throw new Error("The Pi session did not record the plan update.");
			show(ctx, current);
			return toolResult(current, "updated");
		},
	});
}

export default function (pi: ExtensionAPI): void {
	if (process.env.HARMONY_ORCHESTRATION_ENABLED === "1") registerPlan(pi);
}
