import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { reviewChoice } from "../interaction/review.ts";
import { HarmonyError, requestLocalGoal } from "../transport/request.ts";
import { parseGoal, parseGoals, parseGoalScope, type Goal } from "./schema.ts";

const HELP = "/harmony-goal new | list | attach ID | show [ID] | evidence | pause | resume | complete | abandon | archive ID | detach";
const LOCKED_ENV = ["HOME", "HARMONY_READ_ROOT", "HARMONY_PERMISSION_RULES", "HARMONY_BIN"];

type Change =
	| { kind: "evidence"; criterion: number; reference: string }
	| { kind: "pause" | "resume" }
	| { kind: "complete" | "abandon"; confirm: true };

function detail(goal: Goal): string {
	return [`Goal #${goal.id} · ${goal.state}${goal.archived ? " (archived)" : ""} · revision ${goal.revision}`, goal.objective, "",
		...goal.criteria.map((row, i) => `${i + 1}. ${row.text}\n   Evidence: ${row.evidence === null ? "missing" : row.current ? row.evidence : `stale: ${row.evidence}`}`)].join("\n");
}

function goalId(value: string | undefined): number | undefined {
	if (!value || !/^[1-9][0-9]{0,9}$/u.test(value)) return undefined;
	const id = Number(value);
	return id <= 4_294_967_295 ? id : undefined;
}

export function registerGoals(pi: ExtensionAPI): void {
	const launcher = LOCKED_ENV.map(name => process.env[name]);
	let attached: number | undefined;
	let scope: string | undefined;
	let generation = 0;
	let pending: AbortController | undefined;
	function clear(): void {
		attached = undefined;
		scope = undefined;
		generation++;
		pending?.abort();
	}
	pi.on("session_start", clear);
	pi.on("session_tree", clear);
	pi.on("session_shutdown", clear);

	async function run(args: string, ctx: ExtensionCommandContext, signal: AbortSignal): Promise<void> {
		const turn = generation;
		const current = (): boolean => generation === turn && !signal.aborted &&
			LOCKED_ENV.every((name, index) => process.env[name] === launcher[index]);
		const check = (): void => {
			if (!current()) throw new Error("The goal context changed. Attach again in a verified session.");
		};
		const invoke = async (input: object, mutate = false): Promise<unknown> => {
			check();
			if (scope === undefined) {
				const verified = parseGoalScope(await requestLocalGoal("goal.scope", undefined, ctx.cwd, signal));
				check();
				scope = verified;
			}
			return requestLocalGoal("goal", { scope, input }, ctx.cwd, signal, mutate);
		};
		const notify = (message: string): void => { if (current()) ctx.ui.notify(message, "info"); };
		const [command, rawId, ...extra] = args.trim().split(/\s+/u);
		const id = goalId(rawId);
		if (extra.length > 0 || (rawId !== undefined && ((command !== "show" && command !== "attach" && command !== "archive") || id === undefined))) {
			notify(HELP); return;
		}
		switch (command) {
			case "detach":
				attached = undefined;
				notify("Goal detached from this session.");
				return;
			case "list": {
				const entries = parseGoals(await invoke({ command: "list" }));
				if (entries.length && current()) await reviewChoice(ctx, "Local goals",
					entries.map(entry => `#${entry.id} · ${entry.state}`).join("\n"), "Done", signal);
				else notify("No local goals for this project and profile.");
				return;
			}
			case "new": {
				// Prompt through the operator UI, not the model-facing prompt or history.
				await invoke({ command: "list" });
				check();
				const objective = await ctx.ui.input("Goal objective (non-secret, one line)", undefined, { signal });
				if (!objective?.trim() || !current()) return;
				const criteria: string[] = [];
				for (let i = 1; i <= 8; i++) {
					const value = await ctx.ui.input(`Criterion ${i}${i === 1 ? " (required)" : " (empty to finish)"}`, undefined, { signal });
					if (value === undefined || !current()) return;
					if (!value.trim()) break;
					criteria.push(value);
				}
				if (criteria.length === 0) { notify("Add at least one acceptance criterion."); return; }
				const goal = parseGoal(await invoke({ command: "new", objective, criteria }, true));
				if (!current()) return;
				attached = goal.id;
				notify(`Created and attached goal #${goal.id}.`);
				return;
			}
			case "attach": {
				if (id === undefined) { notify(HELP); return; }
				const goal = parseGoal(await invoke({ command: "attach", id }));
				if (!current()) return;
				attached = goal.id;
				notify(`Attached goal #${goal.id} locally. No work was started.`);
				return;
			}
			case "show": {
				const selected = id ?? attached;
				if (selected === undefined) { notify("Attach a goal first or specify its ID."); return; }
				const goal = parseGoal(await invoke({ command: "inspect", id: selected }));
				if (current()) await reviewChoice(ctx, "Local goal", detail(goal), "Done", signal);
				return;
			}
			case "archive": {
				if (id === undefined) { notify(HELP); return; }
				const goal = parseGoal(await invoke({ command: "inspect", id }));
				if (!current()) return;
				if (goal.archived) { notify("This goal is already archived."); return; }
				if (goal.state === "open" || goal.state === "paused") {
					notify("Close the goal before archiving it."); return;
				}
				const confirmed = await reviewChoice(ctx, "Archive this closed goal?", detail(goal), "Archive goal", signal);
				if (confirmed !== "once" || !current()) return;
				const archived = parseGoal(await invoke({
					command: "archive", id, revision: goal.revision, confirm: true,
				}, true));
				notify(`Archived goal #${archived.id}. It remains available with show.`);
				return;
			}
			case "evidence": case "pause": case "resume": case "complete": case "abandon": {
				if (attached === undefined) { notify("Attach a goal first."); return; }
				const goal = parseGoal(await invoke({ command: "attach", id: attached }));
				if (!current()) return;
				let change: Change;
				if (command === "evidence") {
					if (goal.state !== "open") { notify("Resume the goal before recording evidence."); return; }
					const labels = goal.criteria.map((row, i) => `${i + 1}. ${row.text}`);
					const choice = await ctx.ui.select("Add an evidence reference for:", ["Cancel", ...labels], { signal });
					const criterion = labels.indexOf(choice ?? "") + 1;
					if (criterion === 0 || !current()) return;
					const reference = await ctx.ui.input("Short reference (e.g. commit abc123: tests passed)", undefined, { signal });
					if (!reference?.trim() || !current()) return;
					change = { kind: "evidence", criterion, reference };
				} else if (command === "complete" || command === "abandon") {
					if (command === "complete" && (goal.state !== "open" || goal.criteria.some(row => !row.current))) {
						notify("The goal must be open with evidence for every criterion."); return;
					}
					const confirmed = await reviewChoice(ctx, `${command === "complete" ? "Complete" : "Abandon"} this goal?`,
						detail(goal), command === "complete" ? "Complete goal" : "Abandon goal", signal);
					if (confirmed !== "once" || !current()) return;
					change = { kind: command, confirm: true };
				} else {
					change = { kind: command };
				}
				const updated = parseGoal(await invoke({ command: "update", id: goal.id, revision: goal.revision, change }, true));
				if (!current()) return;
				if (updated.state === "completed" || updated.state === "abandoned") attached = undefined;
				notify(`Goal #${updated.id}: ${updated.state}, revision ${updated.revision}.`);
				return;
			}
			default: notify(HELP);
		}
	}

	pi.registerCommand("harmony-goal", {
		description: "Manage private local goals (operator only).",
		async handler(args, ctx) {
			if (!ctx.hasUI) throw new Error("Harmony goals require an operator UI.");
			if (pending || !ctx.isIdle()) {
				ctx.ui.notify("Finish the current interaction before managing a goal.", "warning");
				return;
			}
			const controller = new AbortController();
			pending = controller;
			const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
			try { await run(args, ctx, signal); }
			catch (error) {
				if (!signal.aborted) ctx.ui.notify(error instanceof HarmonyError ? error.message :
					"Could not verify the local goal operation. Inspect the goal before retrying any change.", "warning");
			} finally {
				controller.abort();
				if (pending === controller) pending = undefined;
			}
		},
	});
}
