import assert from "node:assert/strict";
import { test } from "bun:test";
import { httpRegistry } from "./http-fixtures.ts";
import { apiBindings } from "../../../src/secret/http/api-target.ts";
import { compileApiBatch } from "../../../src/secret/http/api-batch.ts";

const bindings = apiBindings(httpRegistry);
const compile = (input: unknown): ReturnType<typeof compileApiBatch> =>
  compileApiBatch(input, bindings);

const step = {
  id: "a",
  profile: "text-service",
  operation: "translate",
  values: { text: ["Hello"], target_lang: "ES" },
};

test("Secret batch validates fixed bindings and bounded public metadata", () => {
  assert.equal(compile({ steps: [step] }).status, "ready");
  for (const input of [
    { steps: Array.from({ length: 5 }, () => step) },
    { steps: [step, step] },
    {
      steps: [
        {
          ...step,
          values: { ...step.values, credential: "not-a-valid-field" },
        },
      ],
    },
    { steps: [{ ...step, endpoint: "https://not-registered.invalid" }] },
    {
      steps: [{ ...step, values: { ...step.values, text: ["é".repeat(500)] } }],
    },
    {
      profiles: [
        { id: "text-service", binding: "second-service", label: "Override" },
      ],
      steps: [step],
    },
    {
      profiles: [
        { id: "new", binding: "unsupported", label: "Not registered" },
      ],
      steps: [step],
    },
    {
      profiles: [
        { id: "new", binding: "text-service", label: "Misleading\nlabel" },
      ],
      steps: [step],
    },
  ])
    assert.equal(compile(input).status, "invalid");
});

test("Secret batch permits only published backward references and tracks cross-profile inputs", () => {
  const dependent = {
    ...step,
    id: "b",
    profile: "work",
    values: { text: { from: "a", field: "translations" }, target_lang: "EN" },
  };
  const profiles = [
    { id: "work", binding: "second-service", label: "Work draft" },
  ];
  const plan = compile({ profiles, steps: [step, dependent] });
  assert.equal(plan.status, "ready");
  if (plan.status === "ready") {
    assert.equal(plan.steps[1]?.profile.binding, "second-service");
    assert.equal(
      plan.steps[1]?.sources.get("text")?.profile.binding,
      "text-service",
    );
  }
  assert.equal(
    compile({ profiles, steps: [dependent, step] }).status,
    "invalid",
  );
  assert.equal(
    compile({
      profiles,
      steps: [
        step,
        {
          ...dependent,
          values: {
            ...dependent.values,
            text: { from: "a", field: "credential" },
          },
        },
      ],
    }).status,
    "invalid",
  );
});

test("operators can register distinct HTTPS methods and auth headers without model-provided destinations", () => {
  assert.equal(bindings.size, 3);
  const primary = bindings.get("text-service")?.auth;
  const secondary = bindings.get("second-service")?.auth;
  assert.equal(primary && "prefix" in primary && primary.prefix, "Bearer ");
  assert.equal(
    secondary && "header" in secondary && secondary.header,
    "x-api-key",
  );
  assert.deepEqual(bindings.get("one-shot-service")?.auth, {
    kind: "basic",
    username: "fixture-user",
  });
  assert.equal(
    apiBindings(
      httpRegistry.replace(
        "https://translate.example.invalid",
        "http://127.0.0.1",
      ),
    ).size,
    0,
  );
  assert.equal(
    apiBindings(
      httpRegistry.replace(
        "https://translate.example.invalid",
        "https://log:pass@translate.example.invalid",
      ),
    ).size,
    0,
  );
  assert.equal(
    apiBindings(
      httpRegistry.replace("/v1/translate", "/v1/translate?key=something"),
    ).size,
    0,
  );
});

test("only fields declared by the operator can vary under session approval", () => {
  assert.deepEqual(bindings.get("text-service")?.sessionVariableFields, [
    "text",
  ]);
  for (const invalid of ['["unknown"]', '["text","text"]', "[]"]) {
    assert.equal(
      apiBindings(httpRegistry.replace('["text"]', invalid)).size,
      0,
    );
  }
  assert.equal(
    bindings.get("second-service")?.sessionVariableFields,
    undefined,
  );
});
