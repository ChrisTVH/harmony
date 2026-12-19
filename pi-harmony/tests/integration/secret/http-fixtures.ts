const fields = [
  { name: "text", kind: "strings", required: true },
  { name: "target_lang", kind: "string", required: true },
  { name: "source_lang", kind: "string" },
];

export const httpRegistry = JSON.stringify([
  {
    id: "text-service",
    label: "Text fixture",
    operation: "translate",
    url: "https://translate.example.invalid/v1/translate",
    method: "POST",
    auth: { header: "authorization", prefix: "Bearer " },
    fields,
    sessionVariableFields: ["text"],
    output: { name: "translations", path: ["translations", "*", "text"] },
  },
  {
    id: "second-service",
    label: "Second fixture",
    operation: "translate",
    url: "https://language.example.invalid/v2/translate",
    method: "POST",
    auth: { header: "x-api-key", prefix: "" },
    fields,
    output: { name: "translations", path: ["output", "*", "translation"] },
  },
  {
    id: "one-shot-service",
    label: "One-shot fixture",
    operation: "translate",
    url: "https://translate.example.invalid/v1/translate",
    method: "POST",
    auth: { kind: "basic", username: "fixture-user" },
    credentialLifetime: "one-shot",
    fields,
    output: { name: "translations", path: ["translations", "*", "text"] },
  },
]);
