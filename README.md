# Harmony

Harmony exposes local tools through a single Rust binary. Any client can send JSONL on stdin and read JSONL on stdout. The optional Pi extension uses the same protocol; no model API is required to search.

## Quick start

```sh
cargo build --locked
printf '%s\n' \
  '{"id":"status-1","version":1,"operation":"status"}' \
  '{"id":"list-1","version":1,"operation":"websearch.providers"}' \
  | ./target/debug/harmony
```

Both operations are local. To load search in Pi with anonymous Firecrawl enabled for that process:

```sh
HARMONY_WEBSEARCH_MODE=firecrawl HARMONY_BIN="$PWD/target/debug/harmony" \
  pi -e ./pi-package/extensions/websearch.ts
```

Loading the extension does not send a search. Invoking `harmony_websearch` sends only its `query` to the permitted provider; the tool returns source links and excerpts as external data. It does not open the returned URLs. The `harmony_status` extension remains independently loadable from `pi-package/extensions/status.ts`.

## Web search settings

Set these in the environment of the process starting Harmony (Pi inherits them). Search is disabled by default. The `network` capability is metadata, not permission.

| Setting | Default | Meaning |
| --- | --- | --- |
| `HARMONY_WEBSEARCH_MODE` | `disabled` | `disabled`, `firecrawl`, `tinyfish`, or `auto`. An unrecognized value disables search. A fixed mode never switches providers. |
| `HARMONY_WEBSEARCH_ORDER` | `firecrawl,tinyfish` | In `auto` only: comma-separated provider IDs in attempt order. A subset is allowed; duplicates, an empty list, and unknown IDs disable search. |
| `HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST` | unset | `1` explicitly permits TinyFish requests that may incur charges. Any other value disables TinyFish, even if a key exists. |
| `HARMONY_TINYFISH_API_KEY` | unset | TinyFish key from a trusted local environment. With cost permission, a missing or invalid key leaves TinyFish unavailable. |

[Firecrawl Search](https://www.firecrawl.dev/search) uses the anonymous REST tier with per-IP limits. [TinySearch](https://docs.tinyfish.ai/tinysearch/reference) requires a key. TinyFish publishes a free Hobby allowance, but paid plans and wallet spending can incur charges; Harmony cannot infer the plan from a key. Both adapters use only their official HTTPS endpoints, with redirects disabled.

Auto mode skips unavailable providers and tries others **only** after a rate-limit or quota error. Each eligible provider can receive the query once, in order; no parallel calls, result aggregation, or waiting for `Retry-After`. Authentication failures, timeouts, malformed responses, and valid empty results do not trigger fallback. Pi starts a fresh process per tool call; there is no affinity, cooldown, or connection reuse between those calls.

## JSONL v1 reference

Each request has `id` (string), `version` (`1`), `operation` (string), and optional `params`. Each input line produces one response, with the same `id` when the envelope parses. Results use `status: "ok"` and `result`; errors use `status: "error"` and `error`. A malformed line or a line over 64 KiB (excluding the trailing LF) reports `invalid_request` with `id: null` and does not end the stream. `status` and `capabilities` still work without `params`.

### `websearch.providers`

List providers and local availability without making network requests.

| Field | Type | Meaning |
| --- | --- | --- |
| `result.providers[]` | object | Provider `id`, display `name`, and `state`: `available`, `disabled`, or `not_configured`. No keys or connectivity check. |

```jsonl
{"id":"list-1","version":1,"operation":"websearch.providers"}
```

### `websearch.query`

Run one locally permitted search. For example, starting Harmony with `HARMONY_WEBSEARCH_MODE=firecrawl` permits this direct request:

| Field | Type | Meaning |
| --- | --- | --- |
| `params.query` | string | Required; non-empty after trimming, at most 2,000 UTF-8 bytes. |
| `params.provider` | string | Optional; `firecrawl` or `tinyfish`. Must already be available under local policy. An explicit selection never rotates. Pi only exposes `query`. |
| `result.provider` | string | Provider that returned the result. Other eligible providers may already have received the query in auto mode. |
| `result.results[]` | object | Up to eight hits in provider order. Each has an HTTP(S) `url` (up to 2,048 UTF-8 bytes), optional `title` (256 bytes), optional `snippet` (768 bytes), and optional `published_at` (UTC RFC 3339 timestamp, or `YYYY-MM-DD` when only the date is known). |

```jsonl
{"id":"query-1","version":1,"operation":"websearch.query","params":{"query":"Rust standard library release notes"}}
```

A confirmed empty search returns `results: []`. Search errors use `invalid_request`, `provider_not_available`, `search_disabled`, `rate_limited`, `quota_exhausted`, `authentication_failed`, `timeout`, `transport_error`, `invalid_provider_response`, or `providers_exhausted`. A rate-limit error can include `error.data.retry_after_seconds` (60 seconds if no valid `Retry-After` was supplied). Errors never include provider response bodies or keys.

The backend allows 12 seconds total, at most 5 seconds per attempt, and reads at most 256 KiB per HTTP body. Pi allows 14 seconds for search, keeps 5 seconds for status, cancels the child on abort, and limits JSONL responses to 64 KiB.

## Verify offline

```sh
cargo fmt --all -- --check
cargo test --workspace --locked
cargo build --workspace --locked --examples
```

For the Pi end-to-end test, point `PI_CLI` at a base Pi `dist/cli.js`. This loads the real extension in Pi with Bun and invokes it directly, using the Rust fixture executable instead of live providers or model inference:

```sh
sandbox=$(mktemp -d)
env -i PATH="$PATH" HOME="$sandbox" TERM=dumb PI_OFFLINE=1 \
  HARMONY_BIN="$PWD/target/debug/examples/websearch_fixture" \
  bun "$PI_CLI" --no-session --no-extensions --mode rpc \
  -e "$PWD/pi-package/tests/websearch-pi.ts"
```

## Architecture

See [Architecture](docs/architecture.md) for layer responsibilities, dependency
direction, and how to add a tool or support another client.
