import assert from "node:assert/strict";
import { test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { secondaryEndpoint } from "../../../src/agents/delegation/config.ts";
import {
  pinSecondaryPngRecipient,
  sameSecondaryRun,
  secondaryRun,
} from "../../../src/agents/delegation/generation.ts";
import { parseReply } from "../../../src/agents/delegation/provider.ts";

const endpoint = secondaryEndpoint({
  HARMONY_SECONDARY_ENDPOINT: "http://127.0.0.1:1234/worker/chat/completions",
  HARMONY_SECONDARY_MODEL: "plain",
  HARMONY_SECONDARY_TOKEN: "fixture-token",
});
const plain: Model<"openai-completions"> = {
  api: "openai-completions",
  provider: "worker",
  id: "plain",
  name: "Plain",
  baseUrl: "http://127.0.0.1:1234/worker/",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 2048,
};
const reasoning: Model<"openai-completions"> = {
  ...plain,
  id: "reasoning",
  reasoning: true,
  compat: {
    thinkingFormat: "openai",
    supportsReasoningEffort: true,
    maxTokensField: "max_completion_tokens",
  },
  thinkingLevelMap: { high: "max", off: "none", xhigh: null },
};
type CatalogueModel =
  Model<"openai-completions"> | Model<"openai-codex-responses">;
function registry(...models: CatalogueModel[]) {
  return {
    getAll: () => models,
    find: (provider: string, id: string) =>
      models.find((model) => model.provider === provider && model.id === id),
  };
}

test("default secondary execution needs no registry match and keeps launcher settings", () => {
  assert.deepEqual(secondaryRun(endpoint, undefined, registry()), {
    launcher: endpoint,
    endpoint,
    controls: { maxSteps: 6 },
  });
  assert.deepEqual(
    secondaryRun(endpoint, { max_steps: 1 }, registry()).controls,
    { maxSteps: 1 },
  );
  assert.throws(
    () => secondaryRun(endpoint, { max_steps: 7 }, registry()),
    /one and six/,
  );
});

test("secondary explicit model and settings cannot change the endpoint or its credential", () => {
  const catalogue = registry(plain, reasoning);
  const sampled = secondaryRun(
    endpoint,
    { temperature: 0, top_p: 0.5 },
    catalogue,
  );
  assert.deepEqual(sampled.controls, {
    maxSteps: 6,
    temperature: 0,
    topP: 0.5,
  });
  const settings = {
    model: "worker/reasoning",
    thinking: "high",
    max_steps: 2,
  } as const;
  const selected = secondaryRun(endpoint, settings, catalogue);
  assert.deepEqual(selected.endpoint, { ...endpoint, model: "reasoning" });
  assert.deepEqual(selected.controls, {
    maxSteps: 2,
    explicitModel: "worker/reasoning",
    reasoningEffort: "max",
    tokenField: "max_completion_tokens",
  });
  assert.equal(
    secondaryRun(endpoint, { ...settings, thinking: "off" }, catalogue).controls
      .reasoningEffort,
    "none",
  );
  assert.ok(
    !sameSecondaryRun(
      selected,
      secondaryRun({ ...endpoint, bearer: "rotated" }, settings, catalogue),
    ),
  );
  assert.ok(
    !sameSecondaryRun(
      selected,
      secondaryRun(
        endpoint,
        settings,
        registry({ ...reasoning, thinkingLevelMap: { high: "high" } }),
      ),
    ),
  );
  assert.throws(
    () =>
      secondaryRun(
        endpoint,
        settings,
        registry({ ...reasoning, baseUrl: "http://127.0.0.1:1234/primary" }),
      ),
    /dedicated endpoint/,
  );
  const incompatible: Model<"openai-codex-responses"> = {
    ...reasoning,
    api: "openai-codex-responses",
    compat: undefined,
  };
  assert.throws(
    () => secondaryRun(endpoint, settings, registry(incompatible)),
    /dedicated endpoint/,
  );
  assert.throws(
    () => secondaryRun(endpoint, { ...settings, temperature: 0 }, catalogue),
    /non-reasoning/,
  );
  assert.throws(
    () => secondaryRun(endpoint, { ...settings, thinking: "xhigh" }, catalogue),
    /does not support/,
  );
  assert.throws(
    () =>
      secondaryRun(
        endpoint,
        { ...settings, thinking: "off" },
        registry({ ...reasoning, thinkingLevelMap: undefined }),
      ),
    /wire value/,
  );
  assert.throws(
    () =>
      secondaryRun(
        endpoint,
        settings,
        registry({
          ...reasoning,
          compat: { ...reasoning.compat, thinkingFormat: "openrouter" },
        }),
      ),
    /flat reasoning_effort/,
  );
  assert.throws(
    () =>
      secondaryRun(
        endpoint,
        { top_p: 0.5 },
        registry(plain, { ...plain, provider: "other" }),
      ),
    /matching Chat Completions/,
  );
});

test("the secondary endpoint must identify the explicitly selected model in its response", () => {
  const response = {
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: "Fixture" },
      },
    ],
  };
  assert.deepEqual(parseReply(response), { kind: "answer", text: "Fixture" });
  assert.throws(
    () =>
      parseReply({
        ...response,
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "Invalid\0answer" },
          },
        ],
      }),
    /Invalid secondary completion/u,
  );
  assert.deepEqual(parseReply({ ...response, model: "precise" }, "precise"), {
    kind: "answer",
    text: "Fixture",
  });
  assert.throws(() => parseReply(response, "precise"), /did not confirm/);
  assert.throws(
    () => parseReply({ ...response, model: "default" }, "precise"),
    /did not confirm/,
  );
});

test("secondary configuration rejects gateway provider restrictions before preparing a request", () => {
  const openRouter: Model<"openai-completions"> = {
    ...plain,
    compat: { openRouterRouting: { only: ["approved-provider"] } },
  };
  const vercel: Model<"openai-completions"> = {
    ...plain,
    compat: { vercelGatewayRouting: { only: ["approved-provider"] } },
  };
  for (const routed of [openRouter, vercel]) {
    assert.throws(
      () => secondaryRun(endpoint, { model: "worker/plain" }, registry(routed)),
      /routing restrictions/,
    );
    assert.throws(
      () => secondaryRun(endpoint, undefined, registry(routed)),
      /routing restrictions/,
    );
  }
  assert.equal(
    secondaryRun(
      endpoint,
      { model: "worker/plain" },
      registry({
        ...plain,
        compat: { openRouterRouting: {}, vercelGatewayRouting: {} },
      }),
    ).endpoint.model,
    "plain",
  );
});

test("secondary inheritance preserves the exact active ID and dedicated credentials", () => {
  const route = secondaryEndpoint(
    {
      HARMONY_SECONDARY_ENDPOINT: endpoint.url,
      HARMONY_SECONDARY_TOKEN: "dedicated",
    },
    true,
  );
  const active: Model<"openai-codex-responses"> = {
    ...reasoning,
    provider: "primary",
    api: "openai-codex-responses",
    baseUrl: "https://primary.example/route",
    compat: undefined,
  };
  const inherited = { model: active, thinking: "high" as const };
  const catalogue = registry(active, reasoning, plain);
  const run = secondaryRun(route, undefined, catalogue, inherited);
  assert.equal(run.endpoint.url, endpoint.url);
  assert.equal(run.endpoint.bearer, "dedicated");
  assert.equal(run.endpoint.model, active.id);
  assert.equal(run.controls.reasoningEffort, "max");
  assert.equal(run.controls.thinking, "high");
  assert.equal(
    secondaryRun(route, { thinking: "off" }, catalogue, inherited).controls
      .reasoningEffort,
    "none",
  );
  assert.equal(
    secondaryRun(
      route,
      { model: "worker/plain", thinking: "off" },
      catalogue,
      inherited,
    ).endpoint.model,
    "plain",
  );
  assert.throws(
    () => secondaryRun(route, { model: "worker/plain" }, catalogue, inherited),
    /thinking level/,
  );
  assert.throws(
    () => secondaryRun(route, undefined, registry(active, plain), inherited),
    /Register exactly one/,
  );
  assert.throws(
    () =>
      secondaryRun(
        route,
        undefined,
        registry(active, reasoning, { ...reasoning, provider: "ambiguous" }),
        inherited,
      ),
    /Register exactly one/,
  );
  assert.throws(
    () => secondaryRun(route, undefined, registry(reasoning), inherited),
    /exact active primary model/,
  );
  assert.ok(
    !sameSecondaryRun(
      run,
      secondaryRun(route, undefined, catalogue, {
        ...inherited,
        thinking: "off",
      }),
    ),
  );
  assert.ok(
    !sameSecondaryRun(
      run,
      secondaryRun(
        route,
        undefined,
        registry(active, { ...reasoning, provider: "replacement" }),
        inherited,
      ),
    ),
  );
});

test("PNG recipient requires one exact image-capable entry on the dedicated route", () => {
  const visual: CatalogueModel = { ...plain, input: ["text", "image"] };
  const foreign: CatalogueModel = {
    ...visual,
    baseUrl: "http://127.0.0.1:1234/other",
  };
  const incompatible: CatalogueModel = {
    ...visual,
    api: "openai-codex-responses",
    compat: undefined,
  };
  for (const models of [
    [],
    [plain],
    [foreign],
    [incompatible],
    [visual, { ...visual, provider: "other" }],
  ]) {
    assert.equal(
      pinSecondaryPngRecipient(registry(...models), endpoint, () => endpoint),
      undefined,
    );
  }
  assert.equal(
    pinSecondaryPngRecipient(registry(visual), endpoint, () => ({
      ...endpoint,
      model: "alias",
    })),
    undefined,
  );
  assert.throws(
    () =>
      pinSecondaryPngRecipient(
        registry({
          ...visual,
          compat: { openRouterRouting: { only: ["fixture"] } },
        }),
        endpoint,
        () => endpoint,
      ),
    /routing restrictions/u,
  );
});

test("PNG recipient loses its local attestation if destination or capability changes", () => {
  const visual: CatalogueModel = { ...plain, input: ["text", "image"] };
  let models: CatalogueModel[] = [visual];
  let current = { ...endpoint };
  const receipt = pinSecondaryPngRecipient(
    { getAll: () => models },
    endpoint,
    () => current,
  );
  assert.ok(receipt);
  assert.equal(receipt.label, endpoint.url + " · " + endpoint.model);
  assert.doesNotMatch(receipt.label, /fixture-token/u);
  const signal = new AbortController().signal;
  receipt.verify(signal);
  for (const target of [
    { ...endpoint, bearer: "rotated" },
    { ...endpoint, url: endpoint.url.replace("/worker/", "/other/") },
    { ...endpoint, model: "alias" },
  ]) {
    current = target;
    assert.throws(() => receipt.verify(signal), /destination changed/u);
  }
  current = { ...endpoint };
  for (const replacement of [
    [],
    [plain],
    [{ ...visual, provider: "replacement" }],
  ]) {
    models = replacement;
    assert.throws(() => receipt.verify(signal), /destination changed/u);
  }
  models = [visual];
  assert.throws(() => receipt.verify(AbortSignal.abort()), {
    name: "AbortError",
  });
});
