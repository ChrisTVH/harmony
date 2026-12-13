import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const ENTRY = "harmony.plan.v1";
export const MAX_STEPS = 12;
export const MAX_TEXT_BYTES = 160;
export const STATUSES = ["pending", "in_progress", "completed", "blocked"] as const;

type Status = typeof STATUSES[number];
export type Step = { id: string; text: string; status: Status };
export type Plan = { revision: string | null; steps: Step[] };

export function validateSteps(value: unknown): Step[] {
	if (!Array.isArray(value) || value.length > MAX_STEPS) throw new Error("A plan can contain up to 12 steps.");
	const ids = new Set<string>();
	let active = 0;
	return value.map(step => {
		if (!step || typeof step !== "object" || Array.isArray(step) ||
			Object.keys(step).some(key => !["id", "text", "status"].includes(key)) ||
			typeof step.id !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/u.test(step.id) ||
			typeof step.text !== "string" || typeof step.status !== "string" ||
			!STATUSES.some(status => status === step.status)) throw new Error("Invalid plan step.");
		if (ids.has(step.id)) throw new Error("Plan step IDs must be unique.");
		ids.add(step.id);
		const text = step.text.trim();
		if (!text || Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES ||
			/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(step.text)) {
			throw new Error("Write each step on one visible line, up to 160 UTF-8 bytes.");
		}
		if (step.status === "in_progress" && ++active > 1) {
			throw new Error("Mark at most one step in progress.");
		}
		return { id: step.id, text, status: step.status as Status };
	});
}

export function readPlan(branch: readonly SessionEntry[]): Plan {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const saved = entry.data;
		if (!saved || typeof saved !== "object" || !("steps" in saved)) {
			throw new Error("The latest saved Harmony plan is invalid.");
		}
		return { revision: entry.id, steps: validateSteps(saved.steps) };
	}
	return { revision: null, steps: [] };
}

export function sameSteps(first: readonly Step[], second: readonly Step[]): boolean {
	return first.length === second.length && first.every((step, i) =>
		step.id === second[i].id && step.text === second[i].text && step.status === second[i].status);
}

const symbols: Record<Status, string> = { pending: "○", in_progress: "▸", completed: "✓", blocked: "!" };

export function planLine(step: Step): string {
	return `${symbols[step.status]} [${step.id}] ${step.text}`;
}

export function widgetLines(steps: readonly Step[]): string[] | undefined {
	if (!steps.length) return undefined;
	const open = steps.filter(step => step.status !== "completed");
	const visible = open.slice(0, 4);
	const lines = [`Plan · ${steps.length - open.length}/${steps.length} completed`, ...visible.map(planLine)];
	if (open.length > visible.length) lines.push(`+${open.length - visible.length} more · /harmony-plan`);
	return lines;
}
