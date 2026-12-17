# Web search

Discover URLs by sending a search query to a locally enabled provider. Use
[web fetch](webfetch.md) when you already have the URL. Search results do
not trigger requests to the links they contain.

For provider settings and approval in Pi, see [the web guide](../../user/guides/web-guide.md).

## `websearch.providers`

List provider metadata and local eligibility. No arguments or network calls.
The response contains `providers` with `id`, `name` and `state`
(`available`, `disabled` or `not_configured`). Availability is not a
connectivity check.

```jsonl
{"id":"providers","version":1,"operation":"websearch.providers"}
```

## `websearch.query`

Send one approved query with the configured provider selection.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `query` | string | yes | — | Search text trimmed to 1–2,000 UTF-8 bytes. |
| `provider` | string | no | launch selection | Explicit `exa`, `firecrawl`, `parallel`, `tavily` or `tinyfish`; must be available and disables fallback. Pi does not expose this parameter. |
| `reviewed_providers` | array of provider IDs | no | no additional restriction | Non-empty allowlist of distinct IDs. No provider outside this list receives the query. |

```jsonl
{"id":"search","version":1,"operation":"websearch.query","params":{"query":"Rust standard library release notes"}}
```

The result's `provider` returned the hits; in auto mode earlier candidates
may already have received the same query. The result contains up to eight
ranked hits, with `url` (up to 2,048 UTF-8 bytes), optional `title` (256),
`snippet` (768), and `published_at` (UTC RFC 3339 or a date). Unsupported
dates are omitted. The backend allows 12 seconds total, up to five seconds
per attempt, and 256 KiB per HTTP body. Rate-limit errors can include
`error.data.retry_after_seconds`. In auto mode a single eligible direct
provider's wait survives `providers_exhausted`, even when Codex was reviewed:
a rate limit does not qualify for Codex fallback. Check `websearch.providers`
for local eligibility before retrying. No response body or provider key is
included in provider errors.

## Credentials and adapters

Storage reads an owner-only, single-link regular TOML file beneath the
operator's Harmony directory. It rejects symlinks, unsafe permissions,
unknown keys, invalid values and oversized input without echoing parse
details. The empty initializer is operator-only and never overwrites a
file. The wire protocol has no credential read, write, or endpoint
override. HTTP uses only fixed origins and sensitive headers; responses
that reflect configured literal keys are rejected.

Adapter contracts: [Exa Search](https://exa.ai/docs/reference/search),
[Firecrawl Search](https://docs.firecrawl.dev/api-reference/endpoint/search),
[Parallel Search v1](https://docs.parallel.ai/search/search-quickstart),
and [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search).

## Codex subscription fallback

The optional `codex` provider is not a REST key provider. The backend
queries `account/read` on the local Codex app server and admits only
supported subscribed ChatGPT plans. It does not read
`auth.json`, consume API-key environment variables, or use unpublished HTTP
routes. It then launches an ephemeral noninteractive Luna turn in a
private temporary directory with read-only sandboxing, no local command
tools and a bounded output schema. The reader requires a completed native
web search and a structured answer emitted after the last search. An
optional Codex exec lifecycle envelope is accepted only if it closes
around a completed web search; it is not itself evidence of a search.
Only normalized result links, titles and snippets are returned as
untrusted web evidence.

The plan must include a reviewed Codex destination. In auto mode the
plan must also cover every eligible direct provider, all of which must
report quota exhaustion before Codex is tried. A partial provider review
still allows direct search. Codex is unavailable if its credential
directory resolves inside the project, is not operator-owned, or has
global agent instructions that could be included despite the project
instruction budget. A model cannot explicitly select Codex to bypass
the automatic order.
Direct attempts keep their existing aggregate budget; Codex has up to 45
seconds including its account check.

An ineligible or signed-out account returns `codex_subscription_required`.
A local JSON-RPC error returns `codex_rpc_error`; malformed replies return
`invalid_provider_response`. Neither error includes account or server details.
