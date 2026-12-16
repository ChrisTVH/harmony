import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { delegationWorkspace, sameWorkspace, type DelegationWorkspace } from "../agents/delegation/workspace.ts";
import type { CommandRoute } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import { projectRequest, type Launch } from "./client.ts";

const Preview = Type.Object({
	token: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
	preview: Type.Object({
		archives: Type.Array(Type.Object({
			kind: Type.Union([Type.Literal("task"), Type.Literal("plan")]),
			id: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,39}(?![\\s\\S])" }),
			reason: Type.Union([Type.Literal("terminal_task"), Type.Literal("inactive_draft")]),
			revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
		}), { maxItems: 1000 }),
		note_capacity_warning: Type.Optional(Type.Integer({ minimum: 160, maximum: 200 })),
	}),
});
const Receipt = Type.Object({ archived: Type.Integer({ minimum: 0, maximum: 1000 }) });

const StartupReceipt = Type.Object({
	archived: Receipt.properties.archived,
	note_capacity_warning: Type.Union([Type.Null(), Type.Integer({ minimum: 160, maximum: 200 })]),
});

export async function runStartupArchive(ctx: ExtensionContext, launch: Launch, scope: DelegationWorkspace,
	current: () => boolean): Promise<void> {
	try {
		const result = await projectRequest(launch, scope, "cleanup", { action: "startup_archive" }, ctx.signal);
		if (!current()) return;
		if (!Value.Check(StartupReceipt, result)) throw new MutationOutcomeUnknown("Invalid startup archive receipt.");
		if (result.archived) {
			notifyOperator(ctx.ui, `Archived ${result.archived} Knowledge records on startup. Nothing was deleted.`, "info");
		}
		if (result.note_capacity_warning !== null) {
			notifyOperator(ctx.ui, `Notepad: ${result.note_capacity_warning}/200 active; no notes were archived.`, "info");
		}
	} catch (error) {
		if (!current()) return;
		if (error instanceof HarmonyError && ["knowledge_denied", "knowledge_disabled", "permission_denied"].includes(error.code)) return;
		const unknown = error instanceof MutationOutcomeUnknown ||
			(error instanceof HarmonyError && error.code === "knowledge_outcome_unknown");
		notifyOperator(ctx.ui, unknown ?
			"Startup archive outcome is uncertain. Inspect the original project's archives before retrying." :
			"Startup archival was not applied. Use /harmony knowledge cleanup to review current records.", "warning");
	}
}

export type BindKnowledgeOperator = (ctx: ExtensionCommandContext) => {
	scope: DelegationWorkspace;
	current(): boolean;
} | undefined;

export function cleanupRoute(launch: Launch, bind: BindKnowledgeOperator): CommandRoute {
	return {
		group: "knowledge", action: "cleanup", description: "Preview and confirm reversible project Knowledge archives.",
		async run(ctx) {
			const binding = bind(ctx);
			if (!binding?.current()) {
				notifyOperator(ctx.ui, "Open the verified project and wait for Pi to be idle before cleaning up Knowledge.", "warning");
				return;
			}
			const { scope, current } = binding;
			const check = async (signal?: AbortSignal): Promise<void> => {
				signal?.throwIfAborted();
				if (!current() || !sameWorkspace(await delegationWorkspace(ctx.cwd, signal ?? AbortSignal.timeout(5000)), scope) || !current()) {
					throw new Error("Project Knowledge scope changed.");
				}
			};
			try {
				await check(ctx.signal);
				const result = await projectRequest(launch, scope, "cleanup", { action: "preview" }, ctx.signal);
				await check(ctx.signal);
				if (!Value.Check(Preview, result)) throw new Error("Invalid cleanup preview.");
				const { archives, note_capacity_warning: count } = result.preview;
				const note = count === undefined ? "" : ` Notepad: ${count}/200 active; no notes will be archived.`;
				if (archives.length === 0) {
					notifyOperator(ctx.ui, "No Knowledge records are due for archival." + note, "info");
					return;
				}
				const tasks = archives.filter(row => row.kind === "task");
				const plans = archives.filter(row => row.kind === "plan");
				const summary = [
					"Project: " + quotedField(scope.root),
					"Archive is reversible. No records will be deleted.",
					...(note ? [note.trim()] : []),
					...(tasks.length ? [`Tasks (${tasks.length}) · completed or cancelled for at least 7 days`,
						...tasks.map(row => `task:${row.id}`)] : []),
					...(plans.length ? [`Plans (${plans.length}) · inactive, unapproved drafts without active tasks`,
						...plans.map(row => `plan:${row.id}`)] : []),
				].join("\n");
				if (await reviewChoice(ctx, "Review Knowledge cleanup", summary, "Archive reviewed records", ctx.signal, check) !== "once") return;
				await check(ctx.signal);
				const applied = await projectRequest(launch, scope, "cleanup", { action: "apply" }, ctx.signal, result.token);
				if (!Value.Check(Receipt, applied) || applied.archived !== archives.length || !current()) {
					throw new MutationOutcomeUnknown("Review archived records before retrying cleanup.");
				}
				notifyOperator(ctx.ui, `Archived ${applied.archived} Knowledge records. Nothing was deleted.`, "info");
			} catch (error) {
				const message = error instanceof MutationOutcomeUnknown ||
					(error instanceof HarmonyError && error.code === "knowledge_outcome_unknown") ?
					"Cleanup outcome is uncertain. Inspect the original project before retrying." :
					error instanceof HarmonyError && error.code === "knowledge_stale" ?
						"The cleanup preview changed. Run the command again to review current records." :
						"Knowledge cleanup was not applied. Check the project, backend and cleanup permissions.";
				notifyOperator(ctx.ui, message, "warning");
			}
		},
	};
}
