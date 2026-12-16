// Private project preference commands. None are exposed to the primary model.
import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import { choices, requestMemoryBroker, type ProjectMemoryLaunch } from "./client.ts";

const closed = { additionalProperties: false };
const Preference = Type.Union([Type.Literal("targeted-tests"), Type.Literal("full-suite")]);
const Inspect = Type.Object({
	override: Type.Union([Type.Null(), Type.Object({
		value: Preference, revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
		updated_utc: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
	}, closed)]),
	global_default: Type.Union([Type.Null(), Preference]),
}, closed);
const Saved = Type.Object({ saved: Type.Literal(true) }, closed);
const Forgotten = Type.Object({ forgotten: Type.Literal(true) }, closed);
const values = choices["test-scope"].map(value => `test-scope=${value}`);

export type ProjectMemoryState = import("typebox").Static<typeof Inspect>;
export type ProjectOverride = NonNullable<ProjectMemoryState["override"]>;

export function projectMemoryAccess(binary: string, home: string, rules: string | undefined) {
	const root = process.env.HARMONY_READ_ROOT;
	const binding = process.env.HARMONY_MEMORY_PROJECT_BINDING;
	if (process.env.HARMONY_MEMORY_PROJECT_PROBE !== "1" || process.env.HARMONY_MCP_ONLY !== "0" ||
		!root || !isAbsolute(root) || !rules || !binding || !/^[a-f0-9]{64}(?![\s\S])/u.test(binding)) return;
	const current = () => process.env.HARMONY_READ_ROOT === root && process.env.HARMONY_MEMORY_PROJECT_BINDING === binding &&
		process.env.HARMONY_MEMORY_PROJECT_PROBE === "1" && process.env.HARMONY_MCP_ONLY === "0" &&
		process.env.HARMONY_REQUIRE_READ_ROOT === "1";
	const request = (ctx: ExtensionContext, input: object) => {
		if (!current()) throw new Error("Project Memory scope changed.");
		const launch: ProjectMemoryLaunch = { root, binding, rules, cwd: ctx.cwd };
		return requestMemoryBroker(binary, home, input, ctx.signal, launch);
	};
	const inspect = async (ctx: ExtensionContext): Promise<ProjectMemoryState> => {
		const state = await request(ctx, { action: "inspect" });
		if (!current() || !Value.Check(Inspect, state) || (state.override && state.global_default !== null)) {
			throw new Error("Invalid project Memory response.");
		}
		return state;
	};
	return { root, current, request, inspect };
}

export type ProjectMemoryAccess = NonNullable<ReturnType<typeof projectMemoryAccess>>;

export function projectMemoryRoutes(access: ProjectMemoryAccess,
	eligible: (ctx: ExtensionContext, bind?: boolean) => boolean,
	epochFor: (ctx: ExtensionContext) => object | undefined,
	failure: (ctx: ExtensionContext, error: unknown) => void): CommandRoute[] {
	const { root, current: launchCurrent } = access;

	const route = (action: "show" | "set" | "forget"): CommandRoute => ({
		group: "memory", action: `project-${action}`,
		description: action === "show" ? "Inspect the local test-scope preference for this project." :
			action === "set" ? "Review and save this project's test-scope preference, without granting model access." :
				"Review and remove this project's test-scope override.",
		...(action === "set" && {
			argument: { usage: "<test-scope=value>", required: true, valid: (value: string) => values.includes(value),
				choices: () => values.map(value => ({ value, label: value })) },
		}),
		async run(ctx, argument) {
			if (!launchCurrent() || !ctx.isIdle() || !eligible(ctx, true)) {
				notifyOperator(ctx.ui, "Project Memory needs an idle, verified Harmony primary in the launch project.", "warning");
				return;
			}
			const owner = ctx.sessionManager;
			const epoch = epochFor(ctx);
			const session = owner.getSessionId();
			const leaf = owner.getLeafId();
			const cwd = ctx.cwd;
			const current = () => launchCurrent() && ctx.sessionManager === owner && ctx.cwd === cwd &&
				owner.getSessionId() === session && owner.getLeafId() === leaf && epochFor(ctx) === epoch &&
				ctx.isIdle() && eligible(ctx);
			const request = (input: object) => access.request(ctx, input);
			try {
				const state = await access.inspect(ctx);
				if (!current()) return;
				const label = `Project: ${quotedField(root)}`;
				if (action === "show") {
					const summary = state.override ? `[stated] test-scope = ${state.override.value} · ${state.override.updated_utc} UTC` :
						`No project override. Global default: ${state.global_default ?? "(not set)"}`;
					notifyOperator(ctx.ui, `${label}\n${summary}`, "info");
					return;
				}
				if (action === "forget") {
					if (!state.override) { notifyOperator(ctx.ui, "There is no project override to remove.", "info"); return; }
					if (await reviewChoice(ctx, "Forget this project's preference?",
						`${label}\nRemove test-scope = ${state.override.value}. This returns to the current global default without changing it.`,
						"Forget project preference", ctx.signal) !== "once" || !current()) return;
					if (!Value.Check(Forgotten, await request({ action, expected: state.override.revision }))) {
						throw new Error("Invalid project Memory receipt.");
					}
					if (current()) notifyOperator(ctx.ui, "Project preference removed. Global Memory was not changed.", "info");
					return;
				}
				const value = argument?.split("=")[1];
				if (!argument || !values.includes(argument) || !Value.Check(Preference, value)) return;
				if (value === state.override?.value) {
					notifyOperator(ctx.ui, "This project already has that preference.", "info");
					return;
				}
				if (await reviewChoice(ctx, "Save this project's preference?",
					`${label}\n[stated] test-scope = ${value}\nPrevious override: ${state.override?.value ?? "(none)"}\nSaving does not grant model access. Changing the revision invalidates existing project sharing.`,
					"Save project preference", ctx.signal) !== "once" || !current()) return;
				if (!Value.Check(Saved, await request({ action, value, expected: state.override?.revision ?? null }))) {
					throw new Error("Invalid project Memory receipt.");
				}
				if (current()) notifyOperator(ctx.ui, "Project preference saved locally.", "info");
			} catch (error) { if (current()) failure(ctx, error); }
		},
	});
	return [route("show"), route("set"), route("forget")];
}
