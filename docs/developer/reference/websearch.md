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
| `provider` | string | no | launch selection | Explicit `firecrawl` or `tinyfish`; must be available and disables fallback. Pi does not expose this parameter. |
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
`error.data.retry_after_seconds`. No response body or provider key is
included in provider errors.
