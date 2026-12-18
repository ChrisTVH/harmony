import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { cleanSessionTitle, confirmedTitleInput, generateSessionTitle, titleInput, titleObservers } from "../../../src/sessions/title.ts";
import { registerSessionTitles } from "../../../extensions/host/session-titles.ts";

test("title input and display are bounded and plain", () => {
	assert.equal(titleInput("/skill:fixture"), undefined);
	assert.equal(titleInput(" !echo example"), undefined);
	assert.equal([...titleInput("😀".repeat(3_000))!].length, 2_000);
	assert.equal(cleanSessionTitle('“Plan\x1b de\u202emigración”\nextra'), "Plan de migración");
	assert.equal([...cleanSessionTitle("😀".repeat(85))!].length, 80);
});

test("title scheduling honors source, session and a manual rename during the request", async () => {
	type Handler = (event: object, ctx: ExtensionContext) => unknown;
	const hooks = new Map<string, Handler>();
	const names: string[] = [];
	const pi = {
		on(event: string, handler: Handler) { hooks.set(event, handler); },
		setSessionName(name: string) { names.push(name); },
	} as unknown as ExtensionAPI;
	const keys = ["HARMONY_REQUIRE_READ_ROOT", "HARMONY_PRIMARY_AGENT", "HARMONY_MCP_ONLY"] as const;
	const previous = keys.map(key => process.env[key]);
	const observers: NonNullable<Awaited<ReturnType<typeof titleObservers>>> = new WeakMap();
	const signals: AbortSignal[] = [];
	let resolve: (name: string) => void = () => {};
	try {
		process.env.HARMONY_REQUIRE_READ_ROOT = "1";
		process.env.HARMONY_PRIMARY_AGENT = "harmony";
		delete process.env.HARMONY_MCP_ONLY;
		registerSessionTitles(pi, async (_registry, _model, _prompt, signal) => {
			signals.push(signal);
			return await new Promise<string>(done => { resolve = done; });
		}, async () => observers, (_registry, _id, record) => {
			record({ model: "fixture", messages: [{ role: "user", content: "Name a safe fixture" }] },
				{ provider: "fixture", id: "fixture", api: "openai-completions", baseUrl: "https://example.invalid" });
			return () => {};
		});
	} finally {
		keys.forEach((key, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	}
	let id = "session-a";
	let parentSession: string | undefined;
	const manager = {
		getSessionId: () => id, getSessionFile: () => "/disposable/session.jsonl",
		getLeafId: () => "leaf", getHeader: () => ({ parentSession }), getEntries: () => [],
	};
	const ctx = {
		mode: "tui", model: { provider: "fixture", id: "fixture", api: "openai-completions", baseUrl: "https://example.invalid" },
		sessionManager: manager, isIdle: () => true,
	} as unknown as ExtensionContext;
	const emit = (name: string, event = {}) => hooks.get(name)?.(event, ctx);
	const turn = (source: string) => {
		emit("input", { source, text: "Name a safe fixture" });
		emit("before_agent_start", { messageType: "user", prompt: "Name a safe fixture" });
		observers.get(manager)?.record({ model: "fixture", messages: [{ role: "user", content: "Name a safe fixture" }] }, () => true);
		emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop", provider: "fixture", api: "openai-completions", model: "fixture" }] });
	};
	await emit("session_start", { reason: "startup" });
	turn("extension");
	assert.equal(signals.length, 0);
	id = "session-b";
	parentSession = "parent";
	await emit("session_start", { reason: "new" });
	turn("interactive");
	assert.equal(signals.length, 0);
	id = "session-c";
	parentSession = undefined;
	await emit("session_start", { reason: "new" });
	turn("interactive");
	assert.equal(signals.length, 1);
	emit("session_info_changed", { name: "Manual title" });
	assert.equal(signals[0]?.aborted, true);
	resolve("Should not be applied");
	await Bun.sleep(0);
	assert.deepEqual(names, []);
	id = "session-d";
	await emit("session_start", { reason: "new" });
	turn("interactive");
	assert.equal(signals.length, 2);
	resolve("One natural title");
	await Bun.sleep(0);
	turn("interactive");
	assert.equal(signals.length, 2);
	assert.deepEqual(names, ["One natural title"]);
});


test("title authorization requires exact user text in a recognized provider payload", () => {
	const part = { role: "user", content: [{ type: "input_text", text: "clean" }] };
	assert.equal(confirmedTitleInput({ model: "a", input: [part] }, "a", "clean"), true);
	for (const [payload, prompt] of [
		[{ model: "a", input: [part] }, "clean marker"],
		[{ model: "other", input: [part] }, "clean"],
		[{ model: "a", input: [{ ...part, role: "system" }] }, "clean"],
		[{ model: "a", input: [{ ...part, content: [...part.content, { type: "image" }] }] }, "clean"],
		[{ model: "a", query: "clean" }, "clean"],
	] as const) assert.equal(confirmedTitleInput(payload, "a", prompt), false);
});


test("title transport is single-shot and rechecks permission immediately before disclosure", async () => {
	let current = true;
	let checked = false;
	const registry = {
		streamSimple(_model: unknown, _context: unknown, opts: {
			transport: string; maxRetries: number; disableContinuation: boolean; cacheRetention: string;
			onPayload: () => void;
		}) {
			assert.equal(opts.transport, "sse");
			assert.equal(opts.maxRetries, 0);
			assert.equal(opts.disableContinuation, true);
			assert.equal(opts.cacheRetention, "none");
			current = false;
			assert.throws(opts.onPayload, /scope changed/u);
			checked = true;
			return { result: async () => ({ stopReason: "aborted", content: [] }) };
		},
	} as unknown as ExtensionContext["modelRegistry"];
	await generateSessionTitle(registry, { provider: "fixture", id: "fixture", api: "openai-completions", baseUrl: "https://example.invalid" } as NonNullable<ExtensionContext["model"]>,
		"fixture", new AbortController().signal, () => current);
	assert.ok(checked);
});


test("an auth-rerouted or unobserved provider cannot receive the title input", async () => {
	const model = { provider: "fixture", id: "fixture", api: "openai-completions", baseUrl: "https://fixture.invalid" };
	const marker = "unshared private fixture";
	let checked = false;
	const registry = {
		streamSimple(_model: unknown, ctx: { messages: { content: string }[] },
			opts: { onPayload: (payload: unknown, model: unknown) => unknown }) {
			assert.ok(!JSON.stringify(ctx).includes(marker));
			const payload = { model: model.id, messages: [{ role: "user", content: ctx.messages[0]!.content }] };
			assert.throws(() => opts.onPayload(payload, { ...model, baseUrl: "https://other.invalid" }), /scope changed/u);
			checked = true;
			return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "bogus title" }] }) };
		},
	} as unknown as ExtensionContext["modelRegistry"];
	assert.equal(await generateSessionTitle(registry, model as NonNullable<ExtensionContext["model"]>,
		marker, new AbortController().signal, () => true), undefined);
	assert.ok(checked);
});
