import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const ENTRY = "harmony.plan.v1";
export const MAX_STEPS = 12;
export const MAX_TEXT_BYTES = 160;
const StatusSchema = Type.Union([
	Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("blocked"),
]);
export const StepSchema = Type.Object({
	id: Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$", description: "A stable identifier for this step." }),
	text: Type.String({ minLength: 1, maxLength: MAX_TEXT_BYTES }),
	status: StatusSchema,
}, { additionalProperties: false });
export const StepsSchema = Type.Array(StepSchema, { maxItems: MAX_STEPS });
const SavedPlan = Type.Object({ steps: StepsSchema }, { additionalProperties: false });
type Status = Static<typeof StatusSchema>;
export type Step = Static<typeof StepSchema>;
export interface Plan { revision: string | null; steps: Step[] }

export function validateSteps(value: unknown): Step[] {
	if (!Value.Check(StepsSchema, value)) throw new Error("Invalid plan steps: provide up to 12 valid steps.");
	const ids = new Set<string>();
	let active = 0;
	return value.map(step => {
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
		return { id: step.id, text, status: step.status };
	});
}

export function readPlan(branch: readonly SessionEntry[]): Plan {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry || entry.type !== "custom" || entry.customType !== ENTRY) continue;
		const saved = entry.data;
		if (!Value.Check(SavedPlan, saved)) {
			throw new Error("The latest saved Harmony plan is invalid.");
		}
		return { revision: entry.id, steps: validateSteps(saved.steps) };
	}
	return { revision: null, steps: [] };
}

export function sameSteps(first: readonly Step[], second: readonly Step[]): boolean {
	return first.length === second.length && first.every((step, i) => {
		const other = second[i];
		return other !== undefined && step.id === other.id && step.text === other.text && step.status === other.status;
	});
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
	if (open.length > visible.length) lines.push(`+${open.length - visible.length} more · /harmony plan show`);
	return lines;
}
