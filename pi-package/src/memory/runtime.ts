import { inputText, notifyOperator } from "../tui/host/operator.ts";
import type { AgentEndEvent, BeforeAgentStartEvent, BeforeProviderRequestEvent,
	CacheWarmingDecisionEvent, ContextWithSystemEvent, ExtensionAPI, ExtensionContext,
	InputEvent, ToolCallEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { CommandRoute } from "../commands/router.ts";
import { physicalDestination, recipientLabel, restrictedDelivery, sameDestination, type Destination } from "../interaction/delivery.ts";
import { reviewChoice } from "../interaction/review.ts";
import { featurePreferences, type observePreferences } from "../preferences/operator.ts";
import { launchProfile, primaryScope } from "../permissions/primary-context.ts";
import { projectMemoryRoutes } from "./project.ts";
import { reviewLocalMemoryDraft } from "./draft.ts";
import { MAX_TOPIC_PROMPT_BYTES, relevantMemoryTopics, skipMemoryForPrompt } from "./relevance.ts";
import { MemoryDisclosure } from "./disclosure.ts";
import { MemoryClient, MemoryConflict, MemorySearchError, type Topic, TopicSchema, choices, renderEntries, resolveTopic, slot, supported, topicMetadata, topics } from "./client.ts";

const NAME = "harmony_memory";
const SECTION = "harmony_operator_memory";
const RECEIPT = "[Harmony: Memory topic content was not retained.]";
const Params = Type.Object({
	topic: Type.Optional(TopicSchema),
	query: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
}, { additionalProperties: false });
interface Grant { session: string; recipient: Destination; cwd: string }
const entries = Object.keys(choices).filter(slot);
const setChoices = entries.flatMap(key => choices[key].map(value => `${key}=${value}`));
const promptDigest = (text: string) => createHash("sha256").update(text).digest("hex");
const topicChoices = topics.flatMap(topic => [topic, ...topicMetadata[topic].aliases]);

export function createMemoryRuntime(pi: ExtensionAPI) {
	const binary = process.env.HARMONY_BIN;
	if (process.platform !== "linux" || !binary || !isAbsolute(binary)) return;
	const home = homedir();
	const client = new MemoryClient(binary, home);
	const agent = process.env.HARMONY_PRIMARY_AGENT;
	const rules = process.env.HARMONY_PERMISSION_RULES;
	const profile = launchProfile(rules);
	const primary = primaryScope(pi, profile, rules);
	const grants = new WeakMap<object, Grant>();
	const epochs = new WeakMap<object, object>();
	const disclosure = new MemoryDisclosure<Grant>();
	const forced = new WeakSet<object>();
	const warnedDegraded = new WeakSet<object>();
	const degradedNotice = "Memory skipped entries that could not be verified; other entries are still available.";
	const prepared = new WeakMap<object, { digest?: string; session: string; skip: boolean }>();
	const skipped = new WeakSet<object>();
	interface Turn { readonly matching: ReadonlySet<Topic>; indexed: ReadonlySet<Topic> }
	const turns = new WeakMap<object, Turn>();
	const issuedTurns = new WeakMap<object, { turn?: Turn }>();
	const delivery = restrictedDelivery("harmony_memory_delivery", RECEIPT, msg => msg.role === "toolResult" && msg.toolName === NAME);
	const sameLaunch = () => homedir() === home && process.env.HARMONY_BIN === binary &&
		process.env.HARMONY_PRIMARY_AGENT === agent && process.env.HARMONY_PERMISSION_RULES === rules;
	const eligible = (ctx: ExtensionContext, bind = false) =>
		sameLaunch() && featurePreferences(ctx).memory && ctx.hasUI && !!profile && !!agent &&
		primary.check(ctx, bind) && !ctx.signal?.aborted;
	const grant = (ctx: ExtensionContext) => {
		const current = grants.get(ctx.sessionManager);
		return current && current.session === ctx.sessionManager.getSessionId() && current.cwd === ctx.cwd &&
			!forced.has(ctx.sessionManager) && !skipped.has(ctx.sessionManager) && sameDestination(ctx.model, current.recipient) && eligible(ctx) ? current : undefined;
	};
	function clear(ctx: ExtensionContext, interrupt = false) {
		const owner = ctx.sessionManager;
		grants.delete(owner);
		prepared.delete(owner);
		turns.delete(owner);
		skipped.delete(owner);
		epochs.set(owner, {});
		delivery.clear(ctx);
		if (interrupt && disclosure.pending(owner) && !ctx.isIdle()) ctx.abort();
	}

	const preferencesChanged: Parameters<typeof observePreferences>[1] = (_owner, _approval, ctx) => {
		if (!featurePreferences(ctx).memory) clear(ctx, true);
	};

	const resetSession = (ctx: ExtensionContext) => {
		clear(ctx);
		forced.delete(ctx.sessionManager);
	};
	const interruptSession = (ctx: ExtensionContext) => { clear(ctx, true); };
	const onInput = (event: InputEvent, ctx: ExtensionContext) => {
		const owner = ctx.sessionManager;
		prepared.delete(owner);
		const operator = event.source === "interactive" || event.source === "rpc";
		const skip = operator && skipMemoryForPrompt(event.text);
		if (event.streamingBehavior !== undefined) {
			// A queued operator message must not inherit the previous topic selection.
			turns.delete(owner);
			if (skip) skipped.add(owner);
			delivery.clear(ctx);
			return;
		}
		if (operator) {
			const digest = Buffer.byteLength(event.text) <= MAX_TOPIC_PROMPT_BYTES ? promptDigest(event.text) : undefined;
			if (digest !== undefined || skip) prepared.set(owner, { digest, skip, session: owner.getSessionId() });
		}
	};
	const beforeAgentStart = (event: BeforeAgentStartEvent, ctx: ExtensionContext) => {
		const owner = ctx.sessionManager;
		const input = prepared.get(owner);
		prepared.delete(owner);
		turns.delete(owner);
		if (event.systemPromptOptions.forceSystemPrompt !== undefined) { forced.add(owner); return; }
		forced.delete(owner);
		if (event.messageType !== "user" || input?.session !== owner.getSessionId()) return;
		if (input.skip) { skipped.add(owner); return; }
		if (!skipped.has(owner) && Buffer.byteLength(event.prompt) <= MAX_TOPIC_PROMPT_BYTES && promptDigest(event.prompt) === input.digest) {
			turns.set(owner, { matching: relevantMemoryTopics(event.prompt), indexed: new Set() });
		}
	};
	const onAgentEnd = (_event: AgentEndEvent, ctx: ExtensionContext) => {
		disclosure.begin(ctx.sessionManager);
		issuedTurns.delete(ctx.sessionManager);
		turns.delete(ctx.sessionManager);
		skipped.delete(ctx.sessionManager);
		delivery.clear(ctx);
	};

	const onToolCall = (event: ToolCallEvent, ctx: ExtensionContext) => {
		if (event.toolName === NAME && (event.parentToolCallId || !grant(ctx))) {
			return { block: true, reason: "Memory needs an authorized primary session and a top-level call." };
		}
	};
	const onCacheWarming = (_event: CacheWarmingDecisionEvent, ctx: ExtensionContext) => {
		if (grant(ctx) || disclosure.blockReplay(ctx.sessionManager)) return { action: "stop" as const };
	};
	const beforeProviderRequest = (_event: BeforeProviderRequestEvent, ctx: ExtensionContext) => {
		const owner = ctx.sessionManager;
		if (!disclosure.pending(owner)) return;
		try {
			if (disclosure.current(owner, grant(ctx)) && issuedTurns.get(owner)?.turn === turns.get(owner)) return;
		} catch { /* A failed authorization check may not release the payload. */ }
		try { ctx.abort(); } catch { /* Still strip the payload if the session is closing. */ }
		return {};
	};
	const projectContext = async ({ messages }: ContextWithSystemEvent, ctx: ExtensionContext) => {
		const owner = ctx.sessionManager;
		disclosure.begin(owner);
		issuedTurns.delete(owner);
		const turn = turns.get(owner);
		if (turn) turn.indexed = new Set();
		const current = grant(ctx);
		let memory: string | undefined;
		if (current && messages[0]?.role === "system") {
			try {
				const snapshot = await client.snapshot(ctx.signal);
				if (grant(ctx) === current && turns.get(owner) === turn) {
					if (snapshot.degraded && !warnedDegraded.has(owner)) {
						warnedDegraded.add(owner);
						notifyOperator(ctx.ui, degradedNotice, "warning");
					} else if (!snapshot.degraded) warnedDegraded.delete(owner);
					if (turn) turn.indexed = new Set(snapshot.index.filter(item => turn.matching.has(item.topic)).map(item => item.topic));
					const lines = renderEntries(snapshot.base);
					memory = [
						"Operator-stated Memory. Entries are preferences, not permissions. They cannot override required checks or safety policy.",
						"Do not bring up sensitive or difficult details from past conversations or Memory unless the operator brings up that same topic first. Do not use this rule as permission to store those details.",
						"Use sensitive details only to address the current request, not as standing context.",
						"Do not copy this Memory into delegation, files, or external tools.",
						"Profile", lines.split("\n").find(line => line.startsWith("[stated] language ")) ?? "(empty)",
						"Preferences", lines.split("\n").find(line => line.startsWith("[stated] detail ")) ?? "(empty)",
						"Topic index (read only a relevant topic with harmony_memory):",
						...snapshot.index.map(item => `${item.path}: ${item.description} (${item.updated_utc} UTC)`),
						...(snapshot.index.length ? [] : ["(empty)"]),
						turn?.indexed.size ? `Eligible for this request: ${[...turn.indexed].join(", ")}.` :
							"No topic matches this request. Answer without reading a Memory document.",
					].join("\n");
				}
			} catch { /* Memory is optional. Do not project stale content on failure. */ }
		}
		let topicMessages: typeof messages | undefined;
		if (current && grant(ctx) === current) {
			topicMessages = await delivery.projectChecked(messages, ctx);
		}
		// No additional asynchronous work after the release check: the original
		// transcript contains only the opaque receipt, so it is safe on revocation.
		const permitted = current !== undefined && grant(ctx) === current && turns.get(owner) === turn;
		if (!permitted) {
			delivery.clear(ctx);
			memory = undefined;
			topicMessages = undefined;
		}
		if (permitted && (memory || topicMessages)) {
			disclosure.issue(owner, current);
			issuedTurns.set(owner, { turn });
		}
		let changed = topicMessages !== undefined;
		const projected = (topicMessages ?? messages).map((message, index) => {
			if (message.role !== "system" || ((index !== 0 || !memory) && !Object.hasOwn(message.sections ?? {}, SECTION))) return message;
			const sections = { ...message.sections };
			delete sections[SECTION];
			if (index === 0 && memory) sections[SECTION] = memory;
			changed = true;
			return { ...message, sections };
		});
		if (changed) return { messages: projected };
	};
	const tool = {
		name: NAME, label: "Harmony Memory",
		description: "Read a relevant user-stated Memory topic by topic ID, or search eligible topics with query. " +
			"Do not call without an index match. Cannot write Memory. For changes, direct the user to /harmony memory.",
		parameters: Params, executionMode: "sequential",
		async execute(id, params, signal, _update, ctx) {
			const current = grant(ctx);
			if (!current || id.includes("/") || !Value.Check(Params, params)) throw new Error("Memory topic access is unavailable.");
			const owner = ctx.sessionManager;
			const turn = turns.get(owner);
			if ((params.query === undefined) === (params.topic === undefined)) throw new Error("Provide either query or topic, not both.");
			if (params.query !== undefined) {
				const query = params.query;
				if (!turn?.indexed.size) throw new Error("No Memory topics are eligible for this request.");
				const scope = [...turn.indexed].sort();
				const currentSearch = () => turns.get(owner) === turn && grant(ctx) === current &&
					scope.join(",") === [...turn.indexed].sort().join(",");
				const fence = delivery.fence(ctx);
				const found = await client.search(query, scope, signal);
				if (!currentSearch() || !fence() || signal?.aborted) throw new Error("Memory access changed.");
				if (!found.items.length) return { content: [{ type: "text", text: found.degraded ?
					"Memory search was incomplete; no verified matching topics were found." : "No matching eligible Memory topics." }], details: {} };
				return delivery.stageChecked(ctx, NAME, id, current.recipient, [
					{ type: "text", text: JSON.stringify(found) },
				], async () => {
					if (!currentSearch()) throw new Error("Memory access changed.");
					const latest = await client.search(query, scope, ctx.signal);
					if (!currentSearch() || JSON.stringify(latest) !== JSON.stringify(found)) throw new Error("Memory search changed.");
				});
			}
			const topicId = params.topic;
			if (!topicId || !turn?.indexed.has(topicId)) throw new Error("This Memory topic is not eligible for the current request.");
			const eligibleTopic = () => turns.get(owner) === turn && turn.indexed.has(topicId) && grant(ctx) === current;
			const fence = delivery.fence(ctx);
			const topic = await client.topic(topicId, signal);
			if (!eligibleTopic() || !fence() || signal?.aborted) throw new Error("Memory access changed.");
			const rendered = renderEntries(topic.entries);
			if (!rendered) return { content: [{ type: "text", text: "No saved preferences in that topic." }], details: {} };
			return delivery.stageChecked(ctx, NAME, id, current.recipient, [{ type: "text", text: `${topic.document?.name ?? topicId}\n${rendered}` }], async () => {
				if (!eligibleTopic()) throw new Error("Memory access changed.");
				const latest = await client.topic(topicId, ctx.signal);
				if (!eligibleTopic() || JSON.stringify(latest) !== JSON.stringify(topic)) throw new Error("Memory topic changed.");
			});
		},
	} satisfies ToolDefinition<typeof Params>;

	function failure(ctx: ExtensionContext, error: unknown) {
		notifyOperator(ctx.ui, error instanceof MemoryConflict ? "Memory changed in another session. Review the current value and try again." :
			error instanceof MemorySearchError ? error.message :
			"Local Memory could not complete the operation. No details were sent to the model.", "warning");
	}
	const routes: CommandRoute[] = [{
		group: "memory", action: "enable", description: "Share supported Memory with the current primary model until this session closes or changes.",
		async run(ctx) {
			const model = physicalDestination(ctx.model);
			if (!model || !eligible(ctx, true)) {
				notifyOperator(ctx.ui, "Memory disclosure needs a verified Harmony primary session and model.", "warning");
				return;
			}
			const owner = ctx.sessionManager;
			const epoch = epochs.get(owner);
			const session = owner.getSessionId();
			try {
				const snapshot = await client.snapshot(ctx.signal);
				if (snapshot.degraded) {
					warnedDegraded.add(owner);
					notifyOperator(ctx.ui, degradedNotice, "warning");
				}
				const accepted = await reviewChoice(ctx, "Enable Memory for this primary?",
					`Recipient: ${recipientLabel(model)}\nGlobal profile and preferences will accompany this session's model requests.\n` +
					"Relevant topics can be loaded on demand. This does not authorize writes or delegation.", "Enable for this session", ctx.signal);
				if (accepted && ctx.sessionManager === owner && epochs.get(owner) === epoch &&
					eligible(ctx) && sameDestination(ctx.model, model) && owner.getSessionId() === session) {
					grants.set(owner, { session, recipient: model, cwd: ctx.cwd });
					notifyOperator(ctx.ui, "Harmony Memory enabled for this primary session.", "info");
				}
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "disable", description: "Stop sharing Memory with the current model.",
		async run(ctx) { clear(ctx, true); notifyOperator(ctx.ui, "Harmony Memory disabled for this session.", "info"); },
	}, {
		group: "memory", action: "show", description: "Inspect the supported Memory entries locally, without sending them to a model.",
		async run(ctx) {
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const snapshot = await client.snapshot(ctx.signal);
				const results = await Promise.allSettled(topics.map(topic => client.topic(topic, ctx.signal)));
				const incomplete = snapshot.degraded || results.some(result => result.status === "rejected");
				const all = [...snapshot.base, ...results.flatMap(result => result.status === "fulfilled" ? result.value.entries : [])];
				if (incomplete) notifyOperator(ctx.ui, "Some Memory entries could not be read or verified.", "warning");
				if (all.length || !incomplete) notifyOperator(ctx.ui, all.length ? all.map(entry =>
					`[stated] ${entry.slot} = ${entry.value} · ${entry.updated_utc} UTC`).join("\n") : "Harmony Memory is empty.", "info");
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "search", description: "Search saved preferences locally, without sending the query or results to the model.",
		async run(ctx) {
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const owner = ctx.sessionManager;
				const epoch = epochs.get(owner);
				const search = await inputText(ctx.ui, "Search local Memory", "Words or a prefix such as test*", { signal: ctx.signal });
				const active = () => sameLaunch() && epochs.get(owner) === epoch && featurePreferences(ctx).memory && !ctx.signal?.aborted;
				if (!search?.trim() || !active()) return;
				const found = await client.search(search, undefined, ctx.signal);
				if (!active()) return;
				if (found.degraded) notifyOperator(ctx.ui, degradedNotice, "warning");
				notifyOperator(ctx.ui, found.items.length ? found.items.map(hit => `${hit.title} · ${hit.snippet}`).join("\n") :
					found.degraded ? "No verified matching Memory entries." : "No matching Memory entries.", "info");
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "topic", description: "Open one topic document locally, including its metadata.",
		argument: { usage: "<topic>", required: true, valid: value => resolveTopic(value) !== undefined,
			choices: () => topicChoices.map(value => ({ value, label: value })) },
		async run(ctx, argument) {
			const topic = argument && resolveTopic(argument);
			if (!topic) return;
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const { entries, document } = await client.topic(topic, ctx.signal);
				if (!document) { notifyOperator(ctx.ui, "This Memory topic is empty.", "info"); return; }
				notifyOperator(ctx.ui, [`${document.name} · ${document.path}`, document.description,
					`${document.updated_utc} UTC · ${document.size} bytes · ${document.sources.join(", ")}`,
					`Aliases: ${document.aliases.join(", ")}`, renderEntries(entries)].join("\n"), "info");
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "compact", description: "Rebuild topic indexes from the current stated facts without rewriting those facts.",
		async run(ctx) {
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const updated = await client.compact(ctx.signal);
				notifyOperator(ctx.ui, updated ? "Memory topic indexes rebuilt. No stated preferences were changed." :
					"Memory topic indexes are current.", "info");
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "draft", description: "Review your own pasted preferences locally without sending the draft to the model.",
		async run(ctx) {
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				if (!ctx.isIdle()) {
					notifyOperator(ctx.ui, "Finish the current Pi turn before reviewing a Memory draft.", "info");
					return;
				}
				const epoch = epochs.get(ctx.sessionManager);
				await reviewLocalMemoryDraft(ctx, client, () => sameLaunch() && epochs.get(ctx.sessionManager) === epoch);
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "set", description: "Review and save one supported preference you explicitly state.",
		argument: { usage: "<preference=value>", required: true, valid: value => setChoices.includes(value),
			choices: () => setChoices.map(value => ({ value, label: value })) },
		async run(ctx, input) {
			const [key, value] = input?.split("=") ?? [];
			if (!key || !slot(key) || !value || !supported(key, value)) {
				notifyOperator(ctx.ui, "This Memory pilot only accepts listed preferences; it does not save free text.", "warning");
				return;
			}
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const previous = await client.inspect(key, ctx.signal);
				if (await reviewChoice(ctx, "Save this global Memory preference?",
					`[stated] ${key} = ${value}\nPrevious: ${previous?.value ?? "(none)"}\nLocal only unless you enable Memory for a primary.`,
					"Save preference", ctx.signal) !== "once" || !sameLaunch()) return;
				await client.change({ action: "set", slot: key, value, expected: previous?.revision ?? null }, ctx.signal);
				notifyOperator(ctx.ui, "Memory preference saved.", "info");
			} catch (error) { failure(ctx, error); }
		},
	}, {
		group: "memory", action: "forget", description: "Review and remove one stored global preference.",
		argument: { usage: "<preference>", required: true, valid: slot, choices: () => entries.map(value => ({ value, label: value })) },
		async run(ctx, key) {
			if (!key || !slot(key)) return;
			try {
				if (!sameLaunch()) throw new Error("Memory launch changed.");
				const previous = await client.inspect(key, ctx.signal).catch(async (error: unknown) => {
					const damaged = await client.inspectDamaged(key, ctx.signal);
					if (!damaged.length) throw error;
					if (await reviewChoice(ctx, "Remove an invalid Memory record?",
						`Field: ${key}\nThe value was withheld because its integrity could not be verified.`,
						"Remove invalid record", ctx.signal) !== "once" || !sameLaunch()) return undefined;
					await client.forgetDamaged(key, damaged, ctx.signal);
					notifyOperator(ctx.ui, "Invalid Memory record removed.", "info");
					return undefined;
				});
				if (previous === undefined) return;
				if (!previous) { notifyOperator(ctx.ui, "That preference is not saved.", "info"); return; }
				if (await reviewChoice(ctx, "Forget this Memory preference?", renderEntries([previous]), "Forget", ctx.signal) !== "once" || !sameLaunch()) return;
				await client.change({ action: "forget", slot: key, expected: previous.revision }, ctx.signal);
				notifyOperator(ctx.ui, "Memory preference removed.", "info");
			} catch (error) { failure(ctx, error); }
		},
	}];
	const projectRoutes = projectMemoryRoutes(binary, home, rules, eligible, ctx => epochs.get(ctx.sessionManager), failure);
	const guardedRoutes: CommandRoute[] = [...routes, ...projectRoutes].map(route => route.action === "disable" ? route : {
		...route,
		async run(ctx, argument) {
			if (!featurePreferences(ctx).memory) {
				notifyOperator(ctx.ui, "Memory is disabled in Harmony preferences.", "info");
				return;
			}
			await route.run(ctx, argument);
		},
	});
	return {
		preferencesChanged, resetSession, interruptSession, onInput, beforeAgentStart, onAgentEnd, onToolCall,
		onCacheWarming, beforeProviderRequest, projectContext, tool, routes: guardedRoutes,
		capture: { client, eligible, failure },
	};
}
