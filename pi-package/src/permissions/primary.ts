import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { request } from "../transport/request.ts";

const Action = Type.Union([
	Type.Literal("status"), Type.Literal("patch.syntax"), Type.Literal("plan.read"), Type.Literal("plan.write"),
	Type.Literal("question"), Type.Literal("read"), Type.Literal("view"), Type.Literal("discover"),
	Type.Literal("patch.apply"), Type.Literal("terminal.exec"), Type.Literal("terminal.observe"),
	Type.Literal("terminal.input"), Type.Literal("terminal.cancel"), Type.Literal("web.fetch"), Type.Literal("web.search"),
]);
type Action = Static<typeof Action>;
const Catalogue = Type.Object({
	profile: Type.Union([Type.Null(), Type.String({ pattern: "^[a-z0-9_-]{1,48}$" })]),
	actions: Type.Array(Action, { maxItems: 15, uniqueItems: true }),
}, { additionalProperties: false });

type Catalogue = Static<typeof Catalogue>;
interface ToolRequirement { all: readonly Action[]; any?: readonly Action[]; isolation?: true }

const tools = new Map<string, ToolRequirement>([
	["harmony_status", { all: ["status"] }],
	["harmony_read", { all: ["read"] }],
	["harmony_view", { all: ["read", "view"] }],
	["harmony_ls", { all: ["read", "discover"] }],
	["harmony_find", { all: ["read", "discover"] }],
	["harmony_grep", { all: ["read", "discover"] }],
	["harmony_check_patch_syntax", { all: ["patch.syntax"] }],
	["harmony_preview_patch", { all: ["patch.apply"] }],
	["harmony_apply_patch", { all: ["patch.apply"] }],
	["harmony_exec_command", { all: ["terminal.exec"], isolation: true }],
	["harmony_write_stdin", { all: ["terminal.exec"], any: ["terminal.observe", "terminal.input", "terminal.cancel"], isolation: true }],
	["harmony_websearch", { all: ["web.search"] }],
	["harmony_webfetch", { all: ["web.fetch"] }],
	["harmony_plan", { all: ["plan.read"] }],
	["harmony_ask_question", { all: ["question"] }],
]);

export function parsePrimaryCatalogue(value: unknown): Catalogue {
	if (!Value.Check(Catalogue, value)) throw new Error("Invalid Harmony primary tool catalogue.");
	return value;
}

export function primaryToolAllowed(catalogue: Catalogue, tool: string, isolated: boolean): boolean {
	if (catalogue.profile === null) return true;
	const requirement = tools.get(tool);
	return requirement !== undefined && (!requirement.isolation || isolated) &&
		requirement.all.every(action => catalogue.actions.includes(action)) &&
		(requirement.any === undefined || requirement.any.some(action => catalogue.actions.includes(action)));
}

interface PrimaryGuard { permits(tool: string): boolean }

export function registerPrimaryProfile(pi: ExtensionAPI): PrimaryGuard {
	const rules = process.env.HARMONY_PERMISSION_RULES;
	const binary = process.env.HARMONY_BIN;
	const mode = process.env.HARMONY_TERMINAL_MODE;
	let catalogue: Catalogue | undefined;
	const sameLaunch = (): boolean => process.env.HARMONY_PERMISSION_RULES === rules &&
		process.env.HARMONY_BIN === binary && process.env.HARMONY_TERMINAL_MODE === mode;
	const permits = (tool: string): boolean => sameLaunch() &&
		(rules === undefined || (catalogue !== undefined && primaryToolAllowed(catalogue, tool, mode === "isolated")));

	async function refresh(ctx: ExtensionContext): Promise<void> {
		if (rules === undefined && sameLaunch()) return;
		catalogue = undefined;
		if (sameLaunch()) {
			try { catalogue = parsePrimaryCatalogue(await request("permissions.primary", ctx.cwd, ctx.signal)); }
			catch { /* An invalid policy or incompatible backend never enables a tool. */ }
		}
		const current = pi.getActiveTools();
		const allowed = current.filter(permits);
		if (allowed.length !== current.length) pi.setActiveTools(allowed);
		if (!catalogue && ctx.hasUI) ctx.ui.notify("Harmony could not verify the primary profile. Tools are disabled.", "warning");
	}
	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	pi.on("before_agent_start", (_event, ctx) => refresh(ctx));
	return { permits };
}
