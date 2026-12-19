import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const ProviderId = Type.String({ pattern: "^[a-z][a-z0-9_-]*$" });
const Provider = Type.Object(
  {
    id: ProviderId,
    name: Type.String({ minLength: 1 }),
    state: Type.Union([
      Type.Literal("available"),
      Type.Literal("disabled"),
      Type.Literal("not_configured"),
    ]),
  },
  closed,
);
const Providers = Type.Object({ providers: Type.Array(Provider) }, closed);
const Hit = Type.Object(
  {
    url: Type.String({ minLength: 1 }),
    title: Type.Optional(Type.String()),
    snippet: Type.Optional(Type.String()),
    published_at: Type.Optional(Type.String()),
  },
  closed,
);
const Search = Type.Object(
  { provider: ProviderId, results: Type.Array(Hit, { maxItems: 8 }) },
  closed,
);

export type SearchHit = Static<typeof Hit>;

export function parseProviders(value: unknown): Static<typeof Providers> {
  if (
    !Value.Check(Providers, value) ||
    new Set(value.providers.map((p) => p.id)).size !== value.providers.length
  ) {
    throw new Error("Invalid Harmony web provider list. No query was sent.");
  }
  return value;
}

function publicLink(input: string): boolean {
  if (/[\s<>\\\p{Cc}\p{Cf}]/u.test(input)) return false;
  try {
    const url = new URL(input);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export function parseSearchResult(
  value: unknown,
  approvedProviders: readonly string[],
): Static<typeof Search> {
  if (
    !Value.Check(Search, value) ||
    !approvedProviders.includes(value.provider) ||
    !value.results.every((hit) => publicLink(hit.url))
  ) {
    throw new Error("Invalid Harmony web search result.");
  }
  return value;
}
