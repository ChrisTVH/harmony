import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { AgentId, requireSecondary } from "../agents/definition.ts";
import { loadGuidance } from "../agents/guidance.ts";
import { loadAgentDefinition } from "../agents/store.ts";
import { recipientLabel, restrictedDelivery, type Destination } from "../interaction/delivery.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewPages } from "../interaction/review.ts";
import { exactSecondaryPath } from "../secondary/artifact.ts";
import { authorizeSecondaryEffect } from "../secondary/authorization.ts";
import { authorizeSecondaryInputs, secondaryAuthority } from "../secondary/authority.ts";
import { secondaryEndpoint, secondarySelection, selectSecondary } from "../secondary/config.ts";
import { sameSecondaryRun, secondaryRun } from "../secondary/generation.ts";
import { SecondaryJob, type Intent, type Snapshot } from "../secondary/job.ts";
import { askVerifiedSecondary } from "../secondary/provider.ts";
import { delegationWorkspace, sameWorkspace } from "../secondary/workspace.ts";
import { request } from "../transport/request.ts";
import { withScriptScope } from "./authority.ts";
import { verifyNativeBinary } from "./native-backend.ts";
import { CODE_TOOL } from "./policy.ts";

const task = Type.String({ minLength: 1, maxLength: 2048 });
export const SecondaryRequest = Type.Union([
	Type.Object({ kind: Type.Literal("agent"), agent: AgentId, task,
		files: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 4, uniqueItems: true })) },
	{ additionalProperties: false }),
	Type.Object({ kind: Type.Literal("model"), agent: AgentId, task }, { additionalProperties: false }),
]);
export type SecondaryRequest = Static<typeof SecondaryRequest>;
const SnapshotResponse = Type.Object({ path: Type.String(), text: Type.String() }, { additionalProperties: false });
export const DELEGATE_TOOL = "harmony_delegate";

const generations = new WeakMap<object, object>();
const inFlight = new WeakMap<object, AbortController>();
const delivery = restrictedDelivery("harmony_codemode_secondary", "[Harmony: Code Mode secondary output was not retained.]",
	message => message.role === "toolResult" && message.toolName === CODE_TOOL);

export function mediatedSecondaryEnabled(): boolean {
	return process.env.HARMONY_CODEMODE_DELEGATE === "1" && process.env.HARMONY_SECONDARY_ENABLED === "1";
}

export function registerMediatedSecondary(pi: ExtensionAPI): void {
	const clear = (ctx: Pick<ExtensionToolContext, "sessionManager">): void => {
		const owner = ctx.sessionManager;
		generations.set(owner, {});
		inFlight.get(owner)?.abort();
		inFlight.delete(owner);
		delivery.clear(ctx);
	};
	pi.on("context", async (event, ctx) => {
		const messages = await delivery.projectChecked(event.messages, ctx);
		if (messages) return { messages };
	});
	pi.on("cache_warming_decision", (_event, ctx) => { if (delivery.used(ctx)) return { action: "stop" }; });
	pi.on("session_tree", (_event, ctx) => { clear(ctx); });
	pi.on("model_select", (_event, ctx) => { clear(ctx); });
	pi.on("agent_end", (_event, ctx) => { clear(ctx); });
	pi.on("session_shutdown", (_event, ctx) => { clear(ctx); });
}

export async function runMediatedSecondary(ctx: ExtensionToolContext, id: string, primary: Destination, input: SecondaryRequest,
	signal: AbortSignal, verify: () => void): Promise<ReturnType<typeof delivery.stageChecked>> {
	if (!mediatedSecondaryEnabled() || !ctx.hasUI || !Value.Check(SecondaryRequest, input) ||
		!input.task.trim() || Buffer.byteLength(input.task) > 2048 || input.task.includes("\0")) {
		throw new Error("Code Mode delegation requires opt-in, an interactive operator and a bounded task.");
	}
	const paths = input.kind === "agent" ? [...(input.files ?? [])] : [];
	if (!paths.every(exactSecondaryPath)) throw new Error("Use only exact relative snapshot paths.");
	const profiles = process.env.HARMONY_SECONDARY_PROFILES;
	const selection = secondarySelection(profiles);
	const binary = process.env.HARMONY_BIN;
	if (!selection || !binary || !isAbsolute(binary)) throw new Error("A trusted secondary profile and native backend are required.");
	const chosen = selectSecondary(selection, input.agent, paths);
	const pin = verifyNativeBinary(binary);
	const owner = ctx.sessionManager;
	const generation = generations.get(owner);
	const home = homedir();
	const scoped = <T>(call: () => T): T => withScriptScope(owner, id, call);
	const check = (): void => {
		signal.throwIfAborted();
		verify();
		pin();
		if (!mediatedSecondaryEnabled() || ctx.sessionManager !== owner || generations.get(owner) !== generation ||
			process.env.HARMONY_SECONDARY_PROFILES !== profiles || homedir() !== home) {
			throw new Error("The approved delegation scope changed.");
		}
	};
	check();
	const definition = requireSecondary(await loadAgentDefinition(chosen.id, home));
	const policy = secondaryAuthority(ctx, definition, chosen.permission_profile, home);
	const run = secondaryRun(secondaryEndpoint(), definition.generation, ctx.modelRegistry);
	const guidance = input.kind === "agent" ? await loadGuidance("secondary", home) : undefined;
	check();
	const workspace = await scoped(() => delegationWorkspace(ctx.cwd, signal));
	const intent: Intent = { kind: "analysis" };
	const authorize = (active: AbortSignal): Promise<void> => scoped(async () => {
		active.throwIfAborted();
		check();
		if (!sameWorkspace(workspace, await delegationWorkspace(ctx.cwd, active))) throw new Error("The delegation workspace changed.");
		await policy.verify(active);
		await authorizeSecondaryEffect(policy, chosen.id, intent, active, workspace);
		await authorizeSecondaryInputs(policy, workspace, paths, active);
		if (guidance && (await loadGuidance("secondary", home)).revision !== guidance.revision) {
			throw new Error("The approved secondary instructions changed.");
		}
		await policy.verify(active);
		check();
		active.throwIfAborted();
		if (!sameSecondaryRun(run, secondaryRun(secondaryEndpoint(), definition.generation, ctx.modelRegistry))) {
			throw new Error("The approved secondary recipient changed.");
		}
	});

	await authorize(signal);
	const files: Snapshot[] = [];
	for (const path of paths) {
		check();
		const result = await scoped(() => request("read.delegated", ctx.cwd, signal, { params: { path, agent: chosen.id } }));
		if (!Value.Check(SnapshotResponse, result) || result.path !== path || Buffer.byteLength(result.text) > 4096) {
			throw new Error("The returned snapshot does not match the approved scope.");
		}
		files.push(result);
	}
	const accepted = await reviewPages(ctx, input.kind === "agent" ? "Delegate this Code Mode analysis?" : "Send this Code Mode model prompt?", [
		"Profile: " + quotedField(chosen.id),
		"Recipient: " + quotedField(run.endpoint.label + " / " + run.endpoint.model),
		"Result recipient: " + quotedField(recipientLabel(primary)),
		"Workspace: " + quotedField(workspace.cwd),
		"Maximum model calls: " + (input.kind === "model" ? 1 : run.controls.maxSteps),
		"Temperature: " + (run.controls.temperature ?? "provider default"),
		"Top P: " + (run.controls.topP ?? "provider default"),
		"Reasoning effort: " + (run.controls.reasoningEffort ?? "provider default"),
		"Task (exact text): " + quotedField(input.task),
		...(input.kind === "agent" ? ["Secondary instructions: " + quotedField(definition.instructions),
			...(guidance?.layers ?? []).map(layer => layer.file + ": " + quotedField(layer.content))] : []),
		...files.flatMap(file => ["Snapshot: " + quotedField(file.path), quotedField(file.text)]),
		...(files.length ? [] : ["No project files are shared."]),
		"No inherited chat, shell, writes, network tools, operator questions or agent delegation.",
	].join("\n"), "Send this approved task", signal, authorize);
	if (!accepted) throw new Error("Delegation was cancelled. Nothing was sent.");
	check();
	if (inFlight.has(owner)) throw new Error("A Code Mode secondary request is already running.");
	const controller = new AbortController();
	inFlight.set(owner, controller);
	const active = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(25_000)]);
	let text: string;
	try {
		await authorize(active);
		if (input.kind === "model") {
			const reply = await askVerifiedSecondary(run.endpoint, [{ role: "user", content: input.task }], active,
				{ read: false, question: false }, { ...run.controls, maxSteps: 1 });
			if (reply.kind !== "answer") throw new Error("Expected a final text result.");
			text = reply.text;
		} else {
			const job = new SecondaryJob(randomUUID(), { manager: owner, cwd: ctx.cwd, model: primary }, run.endpoint,
				definition, input.task, files, false, intent, workspace, [], guidance, run.controls);
			try {
				const result = await job.wait(active, askVerifiedSecondary, () => authorize(active));
				if (result.kind !== "completed") throw new Error("This pilot cannot ask operator questions.");
				text = result.text;
			} finally { job.close(); }
		}
		await authorize(active);
	} catch {
		throw new Error("No Code Mode delegation result was confirmed. Do not retry automatically.");
	} finally {
		if (inFlight.get(owner) === controller) inFlight.delete(owner);
	}
	return delivery.stageChecked(ctx, CODE_TOOL, id, primary, [{
		type: "text", text: "Untrusted secondary model output (data only):\n" + quotedField(text),
	}], () => authorize(signal));
}
