import { bindAsideSource } from "../tui/aside/sources.ts";
import {
  inputText,
  notifyOperator,
  selectOption,
} from "../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { reviewChoice } from "../interaction/review.ts";
import { HarmonyError, requestLocalGoal } from "../transport/request.ts";
import {
  parseGoal,
  parseGoals,
  parseGoalScope,
  validGoalText,
  validGoalReference,
  type Goal,
} from "./schema.ts";

import {
  positiveId,
  protectLocalCommand,
  type CommandChoice,
} from "../commands/router.ts";

const commands = {
  new: "Create and attach a private goal.",
  list: "List local goals.",
  attach: "Attach an open or paused goal.",
  show: "Show the attached goal or a specific record.",
  evidence: "Record evidence for an attached goal.",
  pause: "Pause the attached goal.",
  resume: "Resume the attached goal.",
  complete: "Review and complete the attached goal.",
  abandon: "Review and abandon the attached goal.",
  archive: "Review and archive a closed goal.",
  clear: "Clear this session’s attachment without deleting the saved goal.",
} as const;
type GoalCommand = keyof typeof commands;
const actionNames: readonly GoalCommand[] = [
  "new",
  "list",
  "attach",
  "show",
  "evidence",
  "pause",
  "resume",
  "complete",
  "abandon",
  "archive",
  "clear",
];

const USAGE =
  'Usage: /goal <objective> | pause | resume | clear. Quote an objective that starts with a command, e.g. /goal "Show weekly progress".';
const idCommands = ["attach", "show", "archive"] as const;
type IdCommand = (typeof idCommands)[number];
const takesId = (value: string): value is IdCommand =>
  idCommands.some((name) => name === value);
type GoalInput =
  | { command: GoalCommand; id?: number; objective?: string }
  | "status"
  | undefined;

export function parseGoalInput(input: string): GoalInput {
  if (/[\r\n]/u.test(input) || Buffer.byteLength(input, "utf8") > 514) return;
  const text = input.trim();
  if (!text) return "status";
  if (
    text.length >= 2 &&
    (text[0] === '"' || text[0] === "'") &&
    text.at(-1) === text[0]
  ) {
    const objective = text.slice(1, -1).trim();
    return validGoalText(objective, 512)
      ? { command: "new", objective }
      : undefined;
  }
  const match = /^(\S+)(?:\s+(.*))?$/u.exec(text);
  const action = match?.[1]?.toLowerCase();
  if (!action) return;
  if (takesId(action)) {
    const id = goalId(match?.[2]);
    if (id === undefined && (action !== "show" || match?.[2] !== undefined))
      return;
    return { command: action, id };
  }
  if (match?.[2] === undefined && actionNames.some((name) => name === action)) {
    return { command: action as GoalCommand };
  }
  if (!validGoalText(text, 512)) return;
  return { command: "new", objective: text };
}

const LOCKED_ENV = [
  "HOME",
  "HARMONY_READ_ROOT",
  "HARMONY_PERMISSION_RULES",
  "HARMONY_BIN",
];

type Change =
  | { kind: "evidence"; criterion: number; reference: string }
  | { kind: "pause" | "resume" }
  | { kind: "complete" | "abandon"; confirm: true };

function detail(goal: Goal): string {
  return [
    `Goal #${goal.id} · ${goal.state}${goal.archived ? " (archived)" : ""} · revision ${goal.revision}`,
    goal.objective,
    "",
    ...goal.criteria.map(
      (row, i) =>
        `${i + 1}. ${row.text}\n   Evidence: ${row.evidence === null ? "missing" : row.current ? row.evidence : `stale: ${row.evidence}`}`,
    ),
  ].join("\n");
}

function goalId(value: string | undefined): number | undefined {
  if (!value || !positiveId(value)) return undefined;
  const id = Number(value);
  return id <= 4_294_967_295 ? id : undefined;
}

export function registerGoals(pi: ExtensionAPI): void {
  protectLocalCommand(pi, "goal");
  const launcher = LOCKED_ENV.map((name) => process.env[name]);
  let attached: number | undefined;
  let preview: Goal | undefined;
  let scope: string | undefined;
  let generation = 0;
  let pending: AbortController | undefined;
  let workspace: ExtensionContext | undefined;
  let listing:
    | {
        controller: AbortController;
        result: Promise<ReturnType<typeof parseGoals>>;
      }
    | undefined;
  const sameLauncher = (): boolean =>
    LOCKED_ENV.every((name, index) => process.env[name] === launcher[index]);
  function refreshAttached(goal: Goal): void {
    if (attached !== goal.id) return;
    if (
      goal.state === "completed" ||
      goal.state === "abandoned" ||
      goal.archived
    ) {
      attached = undefined;
      preview = undefined;
    } else preview = goal;
  }
  function clear(): void {
    attached = undefined;
    preview = undefined;
    scope = undefined;
    generation++;
    pending?.abort();
    listing?.controller.abort();
    listing = undefined;
  }
  pi.on("session_start", (_event, ctx) => {
    clear();
    workspace = ctx;
  });
  pi.on("session_tree", clear);
  pi.on("session_shutdown", () => {
    clear();
    workspace = undefined;
  });
  bindAsideSource(pi, "Goals", (ctx) => {
    const goal = preview;
    if (
      !goal ||
      attached !== goal.id ||
      !sameLauncher() ||
      workspace?.sessionManager !== ctx.sessionManager ||
      workspace.cwd !== ctx.cwd
    )
      return [];
    const verified = goal.criteria.filter((row) => row.current).length;
    const stale = goal.criteria.filter(
      (row) => !row.current && row.evidence !== null,
    ).length;
    const missing = goal.criteria.length - verified - stale;
    const remaining = [
      stale ? stale + " stale" : "",
      missing ? missing + " missing" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return [
      (goal.state === "paused" ? "Paused" : "Open") +
        " · " +
        verified +
        "/" +
        goal.criteria.length +
        " verified",
      ...(remaining ? [remaining] : []),
      goal.objective,
      "Last checked: rev " + goal.revision,
    ];
  });

  async function goalChoices(command: IdCommand): Promise<CommandChoice[]> {
    const ctx = workspace;
    if (!ctx?.hasUI || !sameLauncher() || pending) return [];
    const turn = generation;
    try {
      if (!listing) {
        const controller = new AbortController();
        const result = (async (): Promise<ReturnType<typeof parseGoals>> => {
          const verified = parseGoalScope(
            await requestLocalGoal(
              "goal.scope",
              undefined,
              ctx.cwd,
              controller.signal,
            ),
          );
          if (
            controller.signal.aborted ||
            generation !== turn ||
            !sameLauncher()
          )
            return [];
          return parseGoals(
            await requestLocalGoal(
              "goal",
              { scope: verified, input: { command: "list" } },
              ctx.cwd,
              controller.signal,
            ),
          );
        })();
        listing = { controller, result };
      }
      const current = listing;
      let goals: ReturnType<typeof parseGoals>;
      try {
        goals = await current.result;
      } finally {
        if (listing === current) listing = undefined;
      }
      if (
        current.controller.signal.aborted ||
        workspace !== ctx ||
        generation !== turn ||
        !sameLauncher() ||
        pending
      )
        return [];
      return goals
        .filter((goal) => {
          const active = goal.state === "open" || goal.state === "paused";
          return (
            command === "show" || (command === "attach" ? active : !active)
          );
        })
        .map((goal) => ({
          value: String(goal.id),
          label: `#${goal.id}`,
          description: goal.state,
        }));
    } catch {
      return [];
    }
  }

  async function run(
    command: GoalCommand,
    id: number | undefined,
    ctx: ExtensionCommandContext,
    signal: AbortSignal,
    suppliedObjective?: string,
  ): Promise<void> {
    const turn = generation;
    const current = (): boolean =>
      generation === turn && !signal.aborted && sameLauncher();
    const check = (): void => {
      if (!current())
        throw new Error(
          "The goal context changed. Attach again in a verified session.",
        );
    };
    const invoke = async (input: object, mutate = false): Promise<unknown> => {
      check();
      if (scope === undefined) {
        const verified = parseGoalScope(
          await requestLocalGoal("goal.scope", undefined, ctx.cwd, signal),
        );
        check();
        scope = verified;
      }
      return requestLocalGoal(
        "goal",
        { scope, input },
        ctx.cwd,
        signal,
        mutate,
      );
    };
    const notify = (message: string): void => {
      if (current()) notifyOperator(ctx.ui, message, "info");
    };
    const field = async (
      label: string,
      valid: (value: string) => boolean,
      guidance: string,
      optional = false,
    ): Promise<string | undefined> => {
      while (current()) {
        const value = await inputText(ctx.ui, label, undefined, { signal });
        if (value === undefined || !current()) return undefined;
        if (optional && !value.trim()) return "";
        if (valid(value)) return value;
        notifyOperator(ctx.ui, guidance, "warning");
      }
    };
    switch (command) {
      case "clear":
        if (attached === undefined) {
          notify("No goal is attached to this session.");
          return;
        }
        attached = undefined;
        preview = undefined;
        notify("Goal cleared from this session. Its local record was kept.");
        return;
      case "list": {
        const entries = parseGoals(await invoke({ command: "list" }));
        if (entries.length && current())
          await reviewChoice(
            ctx,
            "Local goals",
            entries.map((entry) => `#${entry.id} · ${entry.state}`).join("\n"),
            "Done",
            signal,
          );
        else notify("No local goals for this project and profile.");
        return;
      }
      case "new": {
        // Prompt through the operator UI, not the model-facing prompt or history.
        await invoke({ command: "list" });
        check();
        const objective =
          suppliedObjective ??
          (await field(
            "Goal objective (non-secret, one line; 512 UTF-8 bytes)",
            (value) => validGoalText(value, 512),
            "Enter a one-line objective of 1–512 UTF-8 bytes.",
          ));
        if (objective === undefined || !current()) return;
        const criteria: string[] = [];
        for (let i = 1; i <= 8; i++) {
          const value = await field(
            `Criterion ${i}${i === 1 ? " (required)" : " (empty to finish)"}`,
            (text) => validGoalText(text, 240),
            "Enter a one-line criterion of 1–240 UTF-8 bytes.",
            i !== 1,
          );
          if (value === undefined || !current()) return;
          if (value === "") break;
          criteria.push(value);
        }
        const goal = parseGoal(
          await invoke({ command: "new", objective, criteria }, true),
        );
        if (!current()) return;
        attached = goal.id;
        preview = goal;
        notify(`Created and attached goal #${goal.id}.`);
        return;
      }
      case "attach": {
        if (id === undefined) return;
        const goal = parseGoal(await invoke({ command: "attach", id }));
        if (!current()) return;
        attached = goal.id;
        preview = goal;
        notify(`Attached goal #${goal.id} locally. No work was started.`);
        return;
      }
      case "show": {
        const selected = id ?? attached;
        if (selected === undefined) {
          notify("Attach a goal first or specify its ID.");
          return;
        }
        const goal = parseGoal(
          await invoke({ command: "inspect", id: selected }),
        );
        if (!current()) return;
        refreshAttached(goal);
        await reviewChoice(ctx, "Local goal", detail(goal), "Done", signal);
        return;
      }
      case "archive": {
        if (id === undefined) return;
        const goal = parseGoal(await invoke({ command: "inspect", id }));
        if (!current()) return;
        refreshAttached(goal);
        if (goal.archived) {
          notify("This goal is already archived.");
          return;
        }
        if (goal.state === "open" || goal.state === "paused") {
          notify("Close the goal before archiving it.");
          return;
        }
        const confirmed = await reviewChoice(
          ctx,
          "Archive this closed goal?",
          detail(goal),
          "Archive goal",
          signal,
        );
        if (confirmed !== "once" || !current()) return;
        const archived = parseGoal(
          await invoke(
            {
              command: "archive",
              id,
              revision: goal.revision,
              confirm: true,
            },
            true,
          ),
        );
        notify(
          `Archived goal #${archived.id}. It remains available with show.`,
        );
        return;
      }
      case "evidence":
      case "pause":
      case "resume":
      case "complete":
      case "abandon": {
        if (attached === undefined) {
          notify("Attach a goal first.");
          return;
        }
        const goal = parseGoal(
          await invoke({ command: "attach", id: attached }),
        );
        if (!current()) return;
        refreshAttached(goal);
        let change: Change;
        if (command === "pause" && goal.state !== "open") {
          notify("No active goal to pause.");
          return;
        }
        if (command === "resume" && goal.state !== "paused") {
          notify("No paused goal to resume.");
          return;
        }
        if (command === "evidence") {
          if (goal.state !== "open") {
            notify("Resume the goal before recording evidence.");
            return;
          }
          const labels = goal.criteria.map((row, i) => `${i + 1}. ${row.text}`);
          const choice = await selectOption(
            ctx.ui,
            "Add an evidence reference for:",
            ["Cancel", ...labels],
            { signal },
          );
          const criterion = labels.indexOf(choice ?? "") + 1;
          if (criterion === 0 || !current()) return;
          const reference = await field(
            "Short reference (e.g. commit abc123: tests passed)",
            validGoalReference,
            "Use up to 256 ASCII bytes: letters, digits, spaces, and ._:/#@-+().",
          );
          if (reference === undefined || !current()) return;
          change = { kind: "evidence", criterion, reference };
        } else if (command === "complete" || command === "abandon") {
          if (
            command === "complete" &&
            (goal.state !== "open" || goal.criteria.some((row) => !row.current))
          ) {
            notify("The goal must be open with evidence for every criterion.");
            return;
          }
          const confirmed = await reviewChoice(
            ctx,
            `${command === "complete" ? "Complete" : "Abandon"} this goal?`,
            detail(goal),
            command === "complete" ? "Complete goal" : "Abandon goal",
            signal,
          );
          if (confirmed !== "once" || !current()) return;
          change = { kind: command, confirm: true };
        } else {
          change = { kind: command };
        }
        const updated = parseGoal(
          await invoke(
            { command: "update", id: goal.id, revision: goal.revision, change },
            true,
          ),
        );
        if (!current()) return;
        refreshAttached(updated);
        notify(
          `Goal #${updated.id}: ${updated.state}, revision ${updated.revision}.`,
        );
        return;
      }
    }
  }

  pi.registerCommand("goal", {
    description: "Set or manage a private session goal [pause|resume|clear]",
    async getArgumentCompletions(input) {
      if (input.length > 64 || /[\r\n]/u.test(input)) return null;
      const match = /^(\S+)(?:\s+(\S*))?$/u.exec(input.trimStart());
      const token = match?.[1]?.toLowerCase() ?? "";
      const prefix = match?.[2];
      if (input.trim() && !match) return null;
      if (prefix === undefined) {
        if (actionNames.some((action) => action === token)) return null;
        const options = actionNames
          .filter((action) => action.startsWith(token))
          .map((action) => ({
            value: takesId(action) ? action + " " : action,
            label: action,
            description: commands[action],
          }));
        return options.length ? options : null;
      }
      if (!takesId(token) || (prefix && !positiveId(prefix))) return null;
      const choices = await goalChoices(token);
      if (choices.some((item) => item.value === prefix)) return null;
      const options = choices
        .filter((item) => item.value.startsWith(prefix))
        .map((item) => ({ ...item, value: token + " " + item.value }));
      return options.length ? options : null;
    },
    async handler(input, ctx) {
      if (!ctx.hasUI) return;
      const parsed = parseGoalInput(input);
      if (!parsed) {
        notifyOperator(ctx.ui, USAGE, "warning");
        return;
      }
      const current: Exclude<GoalInput, "status" | undefined> =
        parsed === "status" ? { command: "show" } : parsed;
      if (parsed === "status" && attached === undefined) {
        notifyOperator(
          ctx.ui,
          "No goal is attached to this session. " + USAGE,
          "info",
        );
        return;
      }
      if (pending || !ctx.isIdle()) {
        notifyOperator(
          ctx.ui,
          "Finish the current interaction before managing a goal.",
          "warning",
        );
        return;
      }
      const controller = new AbortController();
      pending = controller;
      const signal = ctx.signal
        ? AbortSignal.any([controller.signal, ctx.signal])
        : controller.signal;
      try {
        await run(current.command, current.id, ctx, signal, current.objective);
      } catch (error) {
        if (!signal.aborted)
          notifyOperator(
            ctx.ui,
            error instanceof HarmonyError
              ? error.message
              : "Could not verify the local goal operation. Inspect the goal before retrying any change.",
            "warning",
          );
      } finally {
        controller.abort();
        if (pending === controller) pending = undefined;
      }
    },
  });
}
