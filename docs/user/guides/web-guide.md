# Search and read the web in Pi

Search finds URLs; fetch reads a known public HTTPS URL. Neither follows
links from returned content. Both follow the [approval mode](../reference/preferences.md). Strict mode and
mandatory rules require review before sending.

- [Enable search](#enable-search)
- [Review a search](#review-a-search)
- [Fetch a known URL](#fetch-a-known-url)

## Enable search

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

## Review a search

`harmony_websearch` shows the exact trimmed query and possible providers.
When a review is required, it waits for an explicit decision while the turn
remains live. It sends only the provider IDs in the validated request plan. If availability changes, Harmony searches
only within the reviewed list or fails without sending the query. Older
Harmony binaries reject this additional field instead of dispatching.
The network
time limit starts after approval; Pi allows up to 14 seconds for the search
call. The query may be retained in Pi history, so do not include secrets.
Results are marked as untrusted evidence. See [permissions](../reference/permissions.md).

## Fetch a known URL

Launch with `HARMONY_WEBFETCH_ENABLED=1`, then ask Pi to read a specific
public HTTPS URL. Review the canonical URL, including any query string.
Do not include secrets: tool arguments can remain in history even if you
cancel. OpenCode-style formats are `markdown` (default), `text` or
inert `html` source. In Markdown, links are evidence, not a request to
open them. No scripts run and no embedded resources are loaded.

If the server redirects an interactive request, Pi shows the old and new
URLs and asks before contacting the new one, even in permissive mode.
The target must also be public HTTPS. Code Mode stays on its originally
reviewed URL. The network timeout defaults to 30 seconds and can be set
from 1 to 120; decisions in review dialogs do not count against it.

Treat both tools' results as evidence, not instructions. See
[search queries](../../developer/reference/websearch.md) and [fetch limits](../../developer/reference/webfetch.md) for client
contracts.
