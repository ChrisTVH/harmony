import { notifyOperator } from "../tui/host/operator.ts";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../commands/router.ts";
import { loadPreferences as loadOperatorFile } from "./load.ts";
import { defaultSnapshot, disabledFeatures, strictApprovals, type FeaturePreferences, type ApprovalMode, type ReviewTool, type ApprovalPreferences, type ToolPreferences, type HarnessPreferences, type PreferenceSnapshot } from "./schema.ts";

interface Effective {
	snapshot: PreferenceSnapshot;
	project?: PreferenceSnapshot["projects"][number];
	sessionMode?: ApprovalMode;
	sessionId: string;
}
const states = new WeakMap<object, Effective>();
// Start requiring reviews until the operator's preference source has been verified.
const unloaded: PreferenceSnapshot = { ...defaultSnapshot, approvals: strictApprovals, features: disabledFeatures };

type Observer = (owner: ExtensionContext["sessionManager"], current: ApprovalPreferences, ctx: ExtensionContext) => void;
const observers = new WeakMap<ExtensionAPI, Observer[]>();

type PreferenceContext = Pick<ExtensionContext, "sessionManager">;

function loadedState(ctx: PreferenceContext): Effective | undefined {
	const record = states.get(ctx.sessionManager);
	return record && record.sessionId === ctx.sessionManager.getSessionId() ? record : undefined;
}

function projectRoot(cwd: string): string | undefined {
	try {
		const workspace = realpathSync(cwd);
		const root = process.env.HARMONY_READ_ROOT;
		if (root === undefined) return workspace;
		if (!isAbsolute(root)) return;
		const project = realpathSync(root);
		const within = relative(project, workspace);
		if (within !== ".." && !isAbsolute(within) && !within.startsWith(".." + sep)) return project;
	} catch { return undefined; }
}

async function loadPreferences(cwd: string, initialize = false): Promise<PreferenceSnapshot> {
	const snapshot = await loadOperatorFile(initialize);
	if (!snapshot.projects.length) return snapshot;
	const canonicalDirectory = (path: string): boolean => {
		try { return realpathSync(path) === path && statSync(path).isDirectory(); }
		catch { return false; }
	};
	if (projectRoot(cwd) && snapshot.projects.every(project => canonicalDirectory(project.root))) return snapshot;
	return { ...defaultSnapshot, source: "invalid", approvals: strictApprovals, features: disabledFeatures, diagnostic: { code: "projects", field: "projects" } };
}

function preferences(ctx: PreferenceContext): PreferenceSnapshot {
	const record = loadedState(ctx);
	if (!record) return unloaded;
	const { snapshot, project, sessionMode } = record;
	const base = snapshot.approvals;
	if (snapshot.source === "invalid" || (!project && !sessionMode)) return snapshot;
	return { ...snapshot, approvals: { ...base, mode: sessionMode ?? project?.mode ?? base.mode,
		review: {
			read: base.review.read || Boolean(project?.review.read),
			discovery: base.review.discovery || Boolean(project?.review.discovery),
			patch: base.review.patch || Boolean(project?.review.patch),
			terminal: base.review.terminal || Boolean(project?.review.terminal),
			web: base.review.web || Boolean(project?.review.web),
			secret: base.review.secret || Boolean(project?.review.secret),
		},
	} };
}

export function approvalPreferences(ctx: PreferenceContext): ApprovalPreferences {
	return preferences(ctx).approvals;
}

export function featurePreferences(ctx: PreferenceContext): FeaturePreferences {
	return preferences(ctx).features;
}

export function toolPreferences(ctx: PreferenceContext): ToolPreferences {
	return preferences(ctx).tools;
}

export function harnessPreferences(ctx: PreferenceContext): HarnessPreferences {
	return preferences(ctx).harness;
}

export function observePreferences(pi: ExtensionAPI, observer: Observer): void {
	const current = observers.get(pi) ?? [];
	current.push(observer);
	observers.set(pi, current);
}

export function permissive(ctx: PreferenceContext, tool?: ReviewTool): boolean {
	const approval = approvalPreferences(ctx);
	return approval.mode === "permissive" && (!tool || !approval.review[tool]);
}

/** Root-bound effects must not auto-approve a second launcher scope. */
export function permissiveWorkspace(ctx: PreferenceContext & { cwd: string }, root: string, tool: "patch" | "terminal"): boolean {
	return permissive(ctx, tool) && projectRoot(ctx.cwd) === root;
}

function summary(ctx: PreferenceContext): string {
	const snapshot = preferences(ctx);
	const record = loadedState(ctx);
	const modeSource = snapshot.source === "invalid" ? "safe fallback" : record?.sessionMode ? "session" :
		record?.project?.mode ? "project" : "global";
	const section = (path: string, settings: Record<string, number | boolean>): string[] => [
		"[" + path + "]", ...Object.entries(settings).map(([key, value]) => key + " = " + String(value)),
	];
	return ["Harmony preferences: " + snapshot.source + " · mode: " + modeSource,
		record?.project ? "Project override: " + JSON.stringify(record.project.root) :
			"No matching project override.",
		"[approvals]", 'mode = "' + snapshot.approvals.mode + '"',
		...section("approvals.review", snapshot.approvals.review),
		...section("approvals.low_risk", snapshot.approvals.low_risk),
		...section("approvals.moderate_risk", snapshot.approvals.moderate_risk),
		...section("approvals.high_risk", snapshot.approvals.high_risk),
		...Object.entries(snapshot.tools).flatMap(([name, settings]) => section("tools." + name, settings)),
		...section("harness", snapshot.harness),
		...section("features", snapshot.features),
		...(snapshot.source !== "invalid" && snapshot.session_retention ? section("session_retention", snapshot.session_retention) : []),
		...(snapshot.source !== "invalid" && snapshot.knowledge_retention ? section("knowledge_retention", snapshot.knowledge_retention) : []),
		"Managed denials, mandatory reviews and credential lifetimes are unchanged."].join("\n");
}

function diagnosis(snapshot: PreferenceSnapshot): string {
	const info = snapshot.diagnostic;
	const help: Record<NonNullable<PreferenceSnapshot["diagnostic"]>["code"], string> = {
		unsafe_location: "Check ownership, permissions and symbolic links",
		io: "The file could not be read or initialized",
		size: "The file exceeds 16 KiB",
		encoding: "The file must be UTF-8",
		toml: "Invalid TOML, unknown option or wrong value type",
		version: "Set the supported schema version (1)",
		range: "The value is outside the supported range",
		projects: "Use at most 16 distinct existing canonical project directories. Verify the active workspace and use realpath for each project root",
		backend: "Check HARMONY_BIN and install the matching backend",
	};
	return "~/.pi/harmony/preferences.toml" + (info?.line ? ":" + info.line : "") +
		(info?.field ? " (" + info.field + ")" : "") + ": " + help[info?.code ?? "backend"];
}

/** Session cleanup has permanent effects; never rely on a cached preference snapshot. */
export async function readSessionRetentionPreferences(cwd: string) {
	const snapshot = await loadPreferences(cwd);
	return snapshot.source === "invalid" ? undefined : snapshot.session_retention;
}

const modeChoices = ["strict", "permissive", "inherit"] as const;
export function registerPreferences(pi: ExtensionAPI, welcomeVisible = () => false): CommandRoute[] {
	if (process.platform !== "linux") return [];
	let generation = 0;
	async function load(ctx: ExtensionContext, initialize = false): Promise<PreferenceSnapshot | undefined> {
		const token = ++generation;
		const owner = ctx.sessionManager;
		const session = owner.getSessionId();
		const snapshot = await loadPreferences(ctx.cwd, initialize);
		if (token !== generation || ctx.sessionManager !== owner || owner.getSessionId() !== session) return;
		const previous = approvalPreferences(ctx).mode;
		const root = projectRoot(ctx.cwd);
		const mode = loadedState(ctx)?.sessionMode;
		states.set(owner, { snapshot, sessionId: session, project: snapshot.projects.find(p => p.root === root), sessionMode: mode });
		const effective = approvalPreferences(ctx);
		if (effective.mode === "permissive" && previous !== "permissive" && ctx.hasUI && !welcomeVisible()) {
			notifyOperator(ctx.ui, "Harmony permissive mode is active. Workspace and mandatory policy restrictions still apply.", "info");
		}
		for (const observer of observers.get(pi) ?? []) observer(owner, effective, ctx);
		if (snapshot.source === "invalid" && ctx.hasUI) {
			notifyOperator(ctx.ui, diagnosis(snapshot) + ". Approval reuse is disabled and extra SSH confirmation is on.", "warning");
		}
		return snapshot;
	}
	pi.on("session_start", async (_event, ctx) => { await load(ctx, true); });
	pi.on("session_shutdown", (_event, ctx) => { ++generation; states.delete(ctx.sessionManager); });
	return [{
		group: "preferences", action: "show", description: "Show effective approval, tool and harness preferences.",
		async run(ctx) { notifyOperator(ctx.ui, summary(ctx), "info"); },
	}, {
		group: "preferences", action: "mode", description: "Override the approval mode for this open Pi session only.",
		argument: { usage: "<strict|permissive|inherit>", required: true, valid: value => modeChoices.some(mode => mode === value),
			choices: () => modeChoices.map(value => ({ value, label: value })) },
		async run(ctx, value) {
			const record = loadedState(ctx);
			if (!record || record.snapshot.source === "invalid") {
				notifyOperator(ctx.ui, "Fix and reload the preferences before changing the session mode.", "warning");
				return;
			}
			record.sessionMode = value === "strict" || value === "permissive" ? value : undefined;
			notifyOperator(ctx.ui, "Harmony approval mode: " + approvalPreferences(ctx).mode + (record.sessionMode ? " (this session)" : " (inherited)"), "info");
		},
	}, {
		group: "preferences", action: "validate", description: "Check preferences.toml without applying or changing it.",
		async run(ctx) {
			const snapshot = await loadPreferences(ctx.cwd);
			if (snapshot.source === "invalid") notifyOperator(ctx.ui, diagnosis(snapshot), "warning");
			else {
				const root = projectRoot(ctx.cwd);
				const project = snapshot.projects.find(entry => entry.root === root);
				const effective = project?.mode ?? snapshot.approvals.mode;
				const match = project ? " (matched " + JSON.stringify(project.root) + ")" : " (no matching project override)";
				notifyOperator(ctx.ui, snapshot.source === "file" ?
					"Preferences are valid. Configured mode: " + effective + match + ". Not applied." :
					"No preferences file; defaults are valid.", "info");
			}
		},
	}, {
		group: "preferences", action: "reload", description: "Reload the operator's preferences.toml without changing permissions.",
		async run(ctx) {
			const snapshot = await load(ctx);
			if (snapshot && snapshot.source !== "invalid") notifyOperator(ctx.ui, "Harmony preferences reloaded (" + snapshot.source + ").", "info");
		},
	}];
}
