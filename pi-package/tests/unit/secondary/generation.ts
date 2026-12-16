import assert from "node:assert/strict";
import { test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { secondaryEndpoint } from "../../../src/agents/delegation/config.ts";
import { sameSecondaryRun, secondaryRun } from "../../../src/agents/delegation/generation.ts";
import { parseReply } from "../../../src/agents/delegation/provider.ts";

const endpoint = secondaryEndpoint({
	HARMONY_SECONDARY_ENDPOINT: "http://127.0.0.1:1234/worker/chat/completions",
	HARMONY_SECONDARY_MODEL: "plain", HARMONY_SECONDARY_TOKEN: "fixture-token",
});
const plain: Model<"openai-completions"> = {
	api: "openai-completions", provider: "worker", id: "plain", name: "Plain",
	baseUrl: "http://127.0.0.1:1234/worker/", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 2048,
};
const reasoning: Model<"openai-completions"> = {
	...plain, id: "reasoning", reasoning: true,
	compat: { thinkingFormat: "openai", supportsReasoningEffort: true, maxTokensField: "max_completion_tokens" },
	thinkingLevelMap: { high: "max", off: "none", xhigh: null },
};
type CatalogueModel = Model<"openai-completions"> | Model<"openai-codex-responses">;
function registry(...models: CatalogueModel[]) {
	return {
		getAll: () => models,
		find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
	};
}

test("default secondary execution needs no registry match and keeps launcher settings", () => {
	assert.deepEqual(secondaryRun(endpoint, undefined, registry()), {
		launcher: endpoint, endpoint, controls: { maxSteps: 6 },
	});
	assert.deepEqual(secondaryRun(endpoint, { max_steps: 1 }, registry()).controls, { maxSteps: 1 });
	assert.throws(() => secondaryRun(endpoint, { max_steps: 7 }, registry()), /one and six/);
});

test("secondary explicit model and settings cannot change the endpoint or its credential", () => {
	const catalogue = registry(plain, reasoning);
	const sampled = secondaryRun(endpoint, { temperature: 0, top_p: 0.5 }, catalogue);
	assert.deepEqual(sampled.controls, { maxSteps: 6, temperature: 0, topP: 0.5 });
	const settings = { model: "worker/reasoning", thinking: "high", max_steps: 2 } as const;
	const selected = secondaryRun(endpoint, settings, catalogue);
	assert.deepEqual(selected.endpoint, { ...endpoint, model: "reasoning" });
	assert.deepEqual(selected.controls, {
		maxSteps: 2, explicitModel: "worker/reasoning", reasoningEffort: "max", tokenField: "max_completion_tokens",
	});
	assert.equal(secondaryRun(endpoint, { ...settings, thinking: "off" }, catalogue).controls.reasoningEffort, "none");
	assert.ok(!sameSecondaryRun(selected, secondaryRun({ ...endpoint, bearer: "rotated" }, settings, catalogue)));
	assert.ok(!sameSecondaryRun(selected, secondaryRun(endpoint, settings,
		registry({ ...reasoning, thinkingLevelMap: { high: "high" } }))));
	assert.throws(() => secondaryRun(endpoint, settings, registry({ ...reasoning, baseUrl: "http://127.0.0.1:1234/primary" })), /dedicated endpoint/);
	const incompatible: Model<"openai-codex-responses"> = { ...reasoning, api: "openai-codex-responses", compat: undefined };
	assert.throws(() => secondaryRun(endpoint, settings, registry(incompatible)), /dedicated endpoint/);
	assert.throws(() => secondaryRun(endpoint, { ...settings, temperature: 0 }, catalogue), /non-reasoning/);
	assert.throws(() => secondaryRun(endpoint, { ...settings, thinking: "xhigh" }, catalogue), /does not support/);
	assert.throws(() => secondaryRun(endpoint, { ...settings, thinking: "off" },
		registry({ ...reasoning, thinkingLevelMap: undefined })), /wire value/);
	assert.throws(() => secondaryRun(endpoint, settings,
		registry({ ...reasoning, compat: { ...reasoning.compat, thinkingFormat: "openrouter" } })), /flat reasoning_effort/);
	assert.throws(() => secondaryRun(endpoint, { top_p: 0.5 }, registry(plain, { ...plain, provider: "other" })), /matching Chat Completions/);
});

test("the secondary endpoint must identify the explicitly selected model in its response", () => {
	const response = { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Fixture" } }] };
	assert.deepEqual(parseReply(response), { kind: "answer", text: "Fixture" });
	assert.deepEqual(parseReply({ ...response, model: "precise" }, "precise"), { kind: "answer", text: "Fixture" });
	assert.throws(() => parseReply(response, "precise"), /did not confirm/);
	assert.throws(() => parseReply({ ...response, model: "default" }, "precise"), /did not confirm/);
});

test("secondary configuration rejects gateway provider restrictions before preparing a request", () => {
	const openRouter: Model<"openai-completions"> = {
		...plain, compat: { openRouterRouting: { only: ["approved-provider"] } },
	};
	const vercel: Model<"openai-completions"> = {
		...plain, compat: { vercelGatewayRouting: { only: ["approved-provider"] } },
	};
	for (const routed of [openRouter, vercel]) {
		assert.throws(() => secondaryRun(endpoint, { model: "worker/plain" }, registry(routed)), /routing restrictions/);
		assert.throws(() => secondaryRun(endpoint, undefined, registry(routed)), /routing restrictions/);
	}
	assert.equal(secondaryRun(endpoint, { model: "worker/plain" },
		registry({ ...plain, compat: { openRouterRouting: {}, vercelGatewayRouting: {} } })).endpoint.model, "plain");
});
