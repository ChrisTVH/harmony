import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { skillReloads } from "../../src/agents/primary/reload-notice.ts";
import { AgentId } from "../../src/agents/definitions/definition.ts";
import { physicalDestination, recipientLabel, restrictedDelivery, sameDestination, type Transcript } from "../../src/interaction/delivery.ts";
import { quotedField as quote } from "../../src/interaction/quote.ts";
import { reviewPages } from "../../src/interaction/review.ts";
import { decideStanding, saveStanding, standingEnabled, useStanding } from "../../src/permissions/operator.ts";
import { exactGrant } from "../../src/permissions/store.ts";
import { StandingScopeSchema, type GrantEntry } from "../../src/permissions/schema.ts";
import { stopTurn } from "../../src/interaction/lifecycle.ts";
import { checkPolicy, type Action } from "../../src/permissions/policy.ts";
import { launchProfile, primaryScope } from "../../src/permissions/primary-context.ts";
import { loadSkill } from "../../src/skills/store.ts";
import { JsonlSessionClient } from "../../src/transport/session.ts";

const SKILL = "harmony_skill";
const EXTERNAL = "harmony_read_external";
const Marker = "harmony_source_delivery";
const Withheld = "[Harmony: reviewed source was not retained.]";
const SkillParams = Type.Object({ id: AgentId }, { additionalProperties: false });
const ExternalParams = Type.Object({ path: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false });
const Prepared = Type.Object({
	root: Type.String({ minLength: 1, maxLength: 2048 }), path: Type.String({ minLength: 1, maxLength: 6145 }),
	approval: Type.String({ pattern: "^[0-9a-f]{32}$" }),
	standing: Type.Optional(StandingScopeSchema),
	root_identity: Type.Optional(Type.String({ pattern: "^[0-9]+:[0-9]+$" })),
}, { additionalProperties: false });
const ExternalText = Type.Object({ path: Type.String(), text: Type.String({ maxLength: 8192 }) }, { additionalProperties: false });

export default function (pi: ExtensionAPI): void {
	const rules = process.env.HARMONY_PERMISSION_RULES;
	const skillsEnabled = process.env.HARMONY_SKILLS_ENABLED === "1";
	const externalRoot = process.env.HARMONY_EXTERNAL_READ_ROOT;
	const binary = process.env.HARMONY_BIN;
	const project = process.env.HARMONY_READ_ROOT;
	const home = process.env.HOME;
	const profile = launchProfile(rules);
	if (process.platform !== "linux" || !profile || (!skillsEnabled && !externalRoot)) return;
	const primary = primaryScope(pi, profile, rules);
	const recordSkillReload = skillReloads(pi);
	const sameLaunch = (): boolean => rules === process.env.HARMONY_PERMISSION_RULES &&
		externalRoot === process.env.HARMONY_EXTERNAL_READ_ROOT && project === process.env.HARMONY_READ_ROOT &&
		binary === process.env.HARMONY_BIN && home === process.env.HOME && skillsEnabled === (process.env.HARMONY_SKILLS_ENABLED === "1");

	const isSource = (msg: Transcript): boolean =>
		msg.role === "toolResult" && (msg.toolName === SKILL || msg.toolName === EXTERNAL);
	const delivery = restrictedDelivery(Marker, Withheld, isSource);
	pi.on("context", async (event, ctx) => {
		if (!sameLaunch() || !primary.check(ctx)) delivery.clear(ctx);
		const messages = await delivery.projectChecked(event.messages, ctx);
		if (messages) return { messages };
	});
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (delivery.used(ctx)) return { action: "stop" };
	});
	pi.on("agent_end", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("model_select", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("session_tree", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("session_shutdown", (_event, ctx) => { delivery.clear(ctx); });

	function scope(ctx: ExtensionContext, signal?: AbortSignal) {
		const model = physicalDestination(ctx.model);
		if (!model) throw new Error("Harmony requires a verified model recipient.");
		const branch = delivery.fence(ctx);
		const current = (): void => {
			signal?.throwIfAborted();
			ctx.signal?.throwIfAborted();
			if (!branch() || !sameDestination(ctx.model, model) || !sameLaunch() || !primary.check(ctx)) {
				throw new Error("The Harmony permission or recipient scope changed.");
			}
		};
		current();
		return { model, current };
	}

	async function requirePolicy(ctx: ExtensionContext, action: Action, resource: string, signal?: AbortSignal) {
		const effect = await checkPolicy(ctx, action, [resource], signal);
		if (effect === "deny") throw new Error("Operation blocked by the local permission policy.");
		return effect;
	}

	if (skillsEnabled) pi.registerTool({
		name: SKILL,
		label: "Harmony Skill",
		description: "Load only the named, authorized local Harmony SKILL.md. Does not run instructions or authorize any other tool.",
		parameters: SkillParams,
		executionMode: "sequential",
		async execute(id, params, signal, _update, ctx) {
			if (!Value.Check(SkillParams, params)) throw new Error("Invalid Harmony skill request.");
			const approved = scope(ctx, signal);
			const effect = await requirePolicy(ctx, "skill", params.id, signal);
			approved.current();
			const instructions = await loadSkill(params.id);
			approved.current();
			if (effect === "ask" && !await reviewPages(ctx, "Load this skill?", [
				"Skill: " + quote(params.id), "Recipient: " + quote(recipientLabel(approved.model)),
				"Exact instructions (JSON-escaped):", quote(instructions),
			].join("\n"), "Load skill once", signal, { action: "skill", resources: [params.id] })) {
				throw new Error("Skill load declined.");
			}
			const latest = await requirePolicy(ctx, "skill", params.id, signal);
			if (latest === "ask" && effect === "allow") throw new Error("The skill now requires an operator review.");
			approved.current();
			return delivery.stageChecked(ctx, SKILL, id, approved.model, [{ type: "text", text: instructions }], async () => {
				const effectNow = await requirePolicy(ctx, "skill", params.id, ctx.signal);
				if ((effectNow === "ask" && effect === "allow") || await loadSkill(params.id) !== instructions ||
					!sameLaunch() || !primary.check(ctx)) {
					throw new Error("The skill or its permission scope changed; request it again.");
				}
			}, undefined, () => recordSkillReload(ctx, params.id, instructions));
		},
	});

	if (externalRoot) pi.registerTool({
		name: EXTERNAL,
		label: "Harmony External Read",
		description: "Request one reviewed, bounded plain-text file under the separate launcher-authorized external directory. Supply a path relative to that directory.",
		parameters: ExternalParams,
		executionMode: "sequential",
		async execute(id, params, signal, _update, ctx) {
			if (!Value.Check(ExternalParams, params)) throw new Error("Invalid external read request.");
			const approved = scope(ctx, signal);
			const client = new JsonlSessionClient(ctx.cwd, {}, "Harmony external read", true);
			let result: string;
			let remember: GrantEntry | undefined;
			let saved: GrantEntry | undefined;
			const requireSavedGrant = () => {
				if (saved && (!sameLaunch() || !primary.check(ctx) || !useStanding(ctx, "external_read", saved))) {
					throw new Error("The saved external read permission changed; request a fresh review.");
				}
			};
			try {
				const preview = await client.request("external.prepare", params, signal);
				if (!Value.Check(Prepared, preview) || preview.root !== externalRoot) throw new Error("Invalid external read preview.");
				approved.current();
				const grant = preview.root_identity && standingEnabled(ctx, "external_read") ?
					exactGrant(preview.standing, ctx.cwd, "external.read", [preview.root, preview.root_identity, preview.path, approved.model, rules],
						JSON.stringify([preview.path, recipientLabel(approved.model)])) : undefined;
				const choice = await decideStanding(ctx, "Read outside this project?", [
					"Directory: " + quote(preview.root), "File: " + quote(preview.path),
					"Recipient: " + quote(recipientLabel(approved.model)), "Read only; at most 8192 UTF-8 bytes.",
					grant ? "Saved permission covers this exact file, including later updates. No other path is covered." : "No permission is saved.",
				].join("\n"), "Read this file once", "external_read", signal, grant);
				if (!choice || (choice === "saved" && !grant)) {
					stopTurn(ctx);
					throw new Error("External read declined.");
				}
				if (choice === "remember") remember = grant;
				if (choice === "saved") saved = grant;
				approved.current();
				requireSavedGrant();
				const text = await client.request("external.read", { ...params, approval: preview.approval }, signal);
				if (!Value.Check(ExternalText, text) || text.path !== preview.path ||
					Buffer.byteLength(text.text) > 8192) throw new Error("Invalid external text result.");
				result = text.text;
			} finally {
				await client.close();
			}
			approved.current();
			requireSavedGrant();
			// Delivery owns the projection fence: appending the receipt advances the original leaf.
			const content = [{ type: "text" as const, text: result }];
			const staged = saved ? delivery.stageChecked(ctx, EXTERNAL, id, approved.model, content, async () => requireSavedGrant()) :
				delivery.stage(ctx, EXTERNAL, id, approved.model, content);
			if (remember) saveStanding(ctx, "external_read", remember);
			return staged;
		},
	});
}
