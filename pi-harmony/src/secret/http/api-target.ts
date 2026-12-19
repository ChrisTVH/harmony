import { isIP } from "node:net";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const PublicField = Type.String({
  pattern: "^[A-Za-z][A-Za-z0-9_-]{0,47}$",
});
export const ApiTarget = PublicField;
export const ApiScalar = Type.Union([
  Type.String(),
  Type.Number(),
  Type.Boolean(),
  Type.Null(),
]);
export const ApiValue = Type.Union([
  ApiScalar,
  Type.Array(ApiScalar, { maxItems: 50 }),
]);
export type ApiScalar = Static<typeof ApiScalar>;

const FieldKind = Type.Union([
  Type.Literal("string"),
  Type.Literal("strings"),
  Type.Literal("number"),
  Type.Literal("boolean"),
]);
const Binding = Type.Object(
  {
    id: ApiTarget,
    label: Type.String({ minLength: 1, maxLength: 64 }),
    operation: PublicField,
    url: Type.String({ minLength: 1, maxLength: 512 }),
    method: Type.Union([
      Type.Literal("GET"),
      Type.Literal("POST"),
      Type.Literal("PUT"),
      Type.Literal("PATCH"),
      Type.Literal("DELETE"),
    ]),
    auth: Type.Union([
      Type.Object(
        {
          header: Type.Union([
            Type.Literal("authorization"),
            Type.Literal("x-api-key"),
            Type.Literal("api-key"),
            Type.Literal("x-auth-token"),
          ]),
          prefix: Type.String({ maxLength: 48, pattern: "^[A-Za-z0-9 _-]*$" }),
        },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          kind: Type.Literal("basic"),
          username: Type.String({ pattern: "^[A-Za-z0-9._@+-]{1,64}$" }),
        },
        { additionalProperties: false },
      ),
    ]),
    credentialLifetime: Type.Optional(
      Type.Union([Type.Literal("session"), Type.Literal("one-shot")]),
    ),
    fields: Type.Array(
      Type.Object(
        {
          name: PublicField,
          kind: FieldKind,
          required: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      { maxItems: 16 },
    ),
    sessionVariableFields: Type.Optional(
      Type.Array(PublicField, { minItems: 1, maxItems: 16, uniqueItems: true }),
    ),
    output: Type.Object(
      {
        name: PublicField,
        path: Type.Array(Type.Union([PublicField, Type.Literal("*")]), {
          minItems: 1,
          maxItems: 6,
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const Registry = Type.Array(Binding, { minItems: 1, maxItems: 12 });
export type ApiBinding = Static<typeof Binding>;

export function apiBindings(
  raw = process.env.HARMONY_SECRET_HTTP_PROFILES,
): ReadonlyMap<string, ApiBinding> {
  const result = new Map<string, ApiBinding>();
  if (!raw || Buffer.byteLength(raw) > 16_384) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Value.Check(Registry, parsed)) return result;
    for (const binding of parsed) {
      const url = new URL(binding.url);
      const host = url.hostname;
      if (
        result.has(binding.id) ||
        !safeName(binding.id) ||
        !safeName(binding.operation) ||
        !safeName(binding.output.name) ||
        binding.fields.some((field) => !safeName(field.name)) ||
        new Set(binding.fields.map((field) => field.name)).size !==
          binding.fields.length ||
        binding.sessionVariableFields?.some(
          (name) => !binding.fields.some((field) => field.name === name),
        ) ||
        binding.output.path.some((part) => part !== "*" && !safeName(part)) ||
        /[\p{Cc}\p{Cf}]/u.test(binding.label) ||
        binding.label.trim() !== binding.label ||
        Buffer.byteLength(JSON.stringify(binding)) > 4096 ||
        url.href !== binding.url ||
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !host.includes(".") ||
        isIP(host) !== 0 ||
        host.endsWith(".") ||
        host.endsWith(".local") ||
        host.endsWith(".localhost") ||
        (binding.method === "GET" && binding.fields.length)
      )
        return new Map();
      result.set(binding.id, binding);
    }
    return result;
  } catch {
    return new Map();
  }
}

export function nativeBinding(binding: ApiBinding): string {
  const { id, url, method, auth, fields, output, credentialLifetime } = binding;
  return JSON.stringify({
    id,
    url,
    method,
    auth,
    fields,
    output,
    credential_lifetime: credentialLifetime,
  });
}

function safeName(value: string): boolean {
  return !["constructor", "prototype", "__proto__"].includes(value);
}

export function matchesField(
  kind: Static<typeof FieldKind>,
  value: unknown,
): boolean {
  switch (kind) {
    case "string":
      return (
        typeof value === "string" &&
        value.length > 0 &&
        Buffer.byteLength(value) <= 512
      );
    case "strings":
      return (
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 8 &&
        value.every((item) => matchesField("string", item))
      );
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
  }
}

export function validBody(
  binding: ApiBinding,
  body: unknown,
): body is Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const entries = Object.entries(body);
  const names = new Map(binding.fields.map((field) => [field.name, field]));
  return (
    entries.every(([key, value]) => {
      const rule = names.get(key);
      return rule !== undefined && matchesField(rule.kind, value);
    }) &&
    binding.fields.every(
      (field) => !field.required || Object.hasOwn(body, field.name),
    )
  );
}

export function apiResource(binding: ApiBinding): string {
  return binding.id + "::" + binding.method + " " + binding.url;
}
