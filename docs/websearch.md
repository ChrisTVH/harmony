# Web search

Discover URLs by sending a search query to a locally enabled provider. Use
[web fetch](webfetch.md) when you already have the URL. Search results do
not trigger requests to the links they contain.

## Launch settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `HARMONY_WEBSEARCH_MODE` | `disabled` | `disabled`, `firecrawl`, `tinyfish` or `auto`. Unknown values disable search. |
| `HARMONY_WEBSEARCH_ORDER` | `firecrawl,tinyfish` | In auto mode, ordered comma-separated subset of these two providers. An invalid or duplicate entry or empty list disables search. |
| `HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST` | unset | Set to `1` to permit TinyFish requests that may be billed. A key alone does not enable them. |
| `HARMONY_TINYFISH_API_KEY` | unset | Trusted-launcher credential for TinyFish. Do not put keys in tool arguments. |

Firecrawl uses an anonymous REST endpoint. TinyFish uses an authenticated
endpoint and requires cost opt-in even if the account has a free allowance.
Harmony cannot infer the account's plan. Auto mode only tries another eligible
provider after rate-limit or quota exhaustion. It does not rotate after an
authentication error, timeout, invalid response or confirmed empty result.
A fixed provider never falls back. Endpoints are fixed and redirects disabled.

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

## Pi review

`harmony_websearch` shows the exact trimmed query and possible providers.
It waits for an explicit decision while the turn remains live and passes the
reviewed provider IDs to Harmony. If availability changes, Harmony searches
only within the reviewed list or fails without sending the query. Older
Harmony binaries reject this additional field instead of dispatching.
The network
time limit starts after approval; Pi allows up to 14 seconds for the search
call. The query may be retained in Pi history, so do not include secrets.
Results are marked as untrusted evidence. See [permissions](permissions.md).
