import { projectKnowledgeEnabled } from "../../src/knowledge/contract.ts";
import { notifyOperator, selectOption } from "../../src/tui/host/operator.ts";
import {
  planLine,
  showPlanWidget,
  showInvalidPlanWidget,
} from "../../src/tui/widgets/plan.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { checkPolicy } from "../../src/permissions/policy.ts";
import {
  ENTRY,
  StepsSchema,
  readPlan,
  sameSteps,
  validateSteps,
  type Plan,
} from "../../src/plan/state.ts";

import {
  registerHarmonyCommands,
  type CommandRoute,
} from "../../src/commands/router.ts";

const Revision = Type.Union([
  Type.Null(),
  Type.String({ minLength: 1, maxLength: 128 }),
]);
const Parameters = Type.Object(
  {
    action: Type.Union([Type.Literal("list"), Type.Literal("replace")]),
    revision: Type.Optional(Revision),
    steps: Type.Optional(StepsSchema),
  },
  { additionalProperties: false },
);
const List = Type.Object(
  { action: Type.Literal("list") },
  { additionalProperties: false },
);
const Replace = Type.Object(
  {
    action: Type.Literal("replace"),
    revision: Revision,
    steps: StepsSchema,
  },
  { additionalProperties: false },
);
type Command = Static<typeof List> | Static<typeof Replace>;
type Status = "current" | "updated" | "unchanged" | "stale";
interface Details extends Plan {
  status: Status;
}

function parseCommand(input: unknown): Command {
  if (Value.Check(List, input)) return input;
  if (Value.Check(Replace, input)) {
    return input;
  }
  throw new Error(
    "List takes no arguments; replace requires a revision and valid steps.",
  );
}

function toolResult(plan: Plan, status: Status): AgentToolResult<Details> {
  const details = { status, ...plan };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  };
}

export function refreshPlan(ctx: ExtensionContext): void {
  try {
    showPlanWidget(ctx, readPlan(ctx.sessionManager.getBranch()));
  } catch {
    showInvalidPlanWidget(ctx);
  }
}

export function registerPlan(pi: ExtensionAPI): CommandRoute[] {
  pi.on("session_start", (_event, ctx) => refreshPlan(ctx));
  pi.on("session_tree", (_event, ctx) => refreshPlan(ctx));
  const showCommand: CommandRoute = {
    group: "plan",
    action: "show",
    description: "Show the current Harmony plan for this session branch.",
    async run(ctx) {
      if (!ctx.hasUI) return;
      const plan = readPlan(ctx.sessionManager.getBranch());
      if (!plan.steps.length) {
        notifyOperator(ctx.ui, "No plan for this branch.", "info");
        return;
      }
      await selectOption(
        ctx.ui,
        "Harmony plan (read-only)",
        ["Close", ...plan.steps.map(planLine)],
        { blockedKind: "question" },
      );
    },
  };
  pi.registerTool({
    name: "harmony_plan",
    label: "Harmony Plan",
    description:
      "Read or replace the plan for the current Pi session branch. List first; replace using the returned revision, or null if no plan exists. Use stable step IDs and mark at most one step in progress. An empty list clears the current plan. A stale result returns the latest plan; reconsider before retrying. The plan does not authorize or execute actions.",
    parameters: Parameters,
    async execute(_id, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      const command = parseCommand(params);
      const leaf = ctx.sessionManager.getLeafId();
      if (
        (await checkPolicy(ctx, "plan.read", ["branch"], signal)) !== "allow" ||
        (command.action === "replace" &&
          (await checkPolicy(ctx, "plan.write", ["branch"], signal)) !==
            "allow")
      ) {
        throw new Error(
          "This plan operation is denied or requires an unavailable approval.",
        );
      }
      signal?.throwIfAborted();
      ctx.signal?.throwIfAborted();
      if (ctx.sessionManager.getLeafId() !== leaf)
        throw new Error("The plan session branch changed.");
      const plan = readPlan(ctx.sessionManager.getBranch());
      switch (command.action) {
        case "list":
          return toolResult(plan, "current");
        case "replace": {
          if (plan.revision !== command.revision)
            return toolResult(plan, "stale");
          const steps = validateSteps(command.steps);
          if (sameSteps(steps, plan.steps))
            return toolResult(plan, "unchanged");
          pi.appendEntry(ENTRY, { steps });
          const current = readPlan(ctx.sessionManager.getBranch());
          if (current.revision === plan.revision)
            throw new Error("The Pi session did not record the plan update.");
          showPlanWidget(ctx, current);
          return toolResult(current, "updated");
        }
      }
    },
  });
  return [showCommand];
}

export function planCommands(pi: ExtensionAPI): CommandRoute[] {
  return !projectKnowledgeEnabled() &&
    process.env.HARMONY_ORCHESTRATION_ENABLED === "1"
    ? registerPlan(pi)
    : [];
}

export default function (pi: ExtensionAPI): void {
  registerHarmonyCommands(pi, planCommands(pi));
}
