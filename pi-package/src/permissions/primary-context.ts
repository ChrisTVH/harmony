import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { quotedField as quote } from "../interaction/quote.ts";
import { globalSkillRoot } from "../skills/store.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

const ENTRY = "harmony-primary-context";
const Binding = Type.Object({ scope: Type.String({ pattern: "^[0-9a-f]{64}$" }) }, { additionalProperties: false });

const Launch = Type.Object({ profile: Type.Optional(Type.Union([
	Type.Null(), Type.String({ pattern: "^[a-z0-9_-]{1,48}$" }),
])) });

export function launchProfile(rules: string | undefined): string | null | undefined {
	if (rules === undefined) return null;
	try {
		const value: unknown = JSON.parse(rules);
		if (Value.Check(Launch, value)) return value.profile ?? null;
	} catch {}
	return undefined;
}

export function primaryScopeNotice(cwd: string, root: string | undefined): string {
	const project = root && isAbsolute(root) ? relative(root, cwd) : "";
	if (project === ".." || project.startsWith(".." + sep) || isAbsolute(project)) {
		return "This session is outside the launch project. Reopen Pi from " + quote(cwd) + " and resume it there.";
	}
	return "Resume from the original project with its original Harmony profile, or start a new Pi session.";
}

export interface PrimaryScope {
	check(ctx: ExtensionContext, bindFresh?: boolean): boolean;
}

export function primaryScope(pi: ExtensionAPI, profile: string | null | undefined, rules: string | undefined): PrimaryScope {
	const boundary = [
		"HARMONY_READ_ROOT", "HARMONY_REQUIRE_READ_ROOT",
		"HARMONY_APPLY_PATCH_ROOT", "HARMONY_APPLY_PATCH_TRUSTED",
		"HARMONY_TERMINAL_ROOT", "HARMONY_TERMINAL_FILES", "HARMONY_TERMINAL_MODE",
	].map(name => ({ name, value: process.env[name] }));
	const sourceBoundary = () => {
		const externalRoot = process.env.HARMONY_EXTERNAL_READ_ROOT;
		const skillsRoot = process.env.HARMONY_SKILLS_ENABLED === "1" ? globalSkillRoot() : undefined;
		return [
			...(externalRoot ? [{ name: "HARMONY_EXTERNAL_READ_ROOT", value: externalRoot }] : []),
			...(skillsRoot ? [{ name: "harmony_skill_directory", value: skillsRoot }] : []),
		];
	};
	const agent = process.env.HARMONY_PRIMARY_AGENT;
	const agentHome = agent === undefined ? undefined : homedir();
	const sources = sourceBoundary();
	const serializedSources = JSON.stringify(sources);
	return {
		check(ctx, bindFresh = false) {
			if (process.env.HARMONY_PRIMARY_AGENT !== agent || (agentHome !== undefined && homedir() !== agentHome)) return false;
			if (serializedSources !== JSON.stringify(sourceBoundary())) return false;
			if (boundary.some(({ name, value }) => process.env[name] !== value)) return false;
			const branch = ctx.sessionManager.getBranch();
			const markers = branch.flatMap(entry => entry.type === "custom" && entry.customType === ENTRY ? [entry.data] : []);
			if (profile === undefined) return false;
			if (profile === null) return agent === undefined && markers.length === 0;
			const scope = createHash("sha256").update(JSON.stringify([profile, rules, ctx.cwd, [...boundary, ...sources], ...(agent === undefined ? [] : [agent, agentHome])])).digest("hex");
			if (markers.length > 0) return markers.length === 1 &&
				Value.Check(Binding, markers[0]) && markers[0].scope === scope;
			const hasConversation = branch.some(entry => entry.type === "message" && entry.message.role !== "system" ||
				entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message");
			if (!bindFresh || hasConversation) return false;
			pi.appendEntry(ENTRY, { scope });
			return this.check(ctx);
		},
	};
}
