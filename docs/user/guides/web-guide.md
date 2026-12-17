# Search and read the web in Pi

Search finds URLs; fetch reads a known public HTTPS URL. Neither follows
links from returned content. Both follow the [approval mode](../reference/preferences.md). Strict mode and
mandatory rules require review before sending.

- [Enable search](#enable-search)
- [Review a search](#review-a-search)
- [Fetch a known URL](#fetch-a-known-url)

## Enable search

Harmony supports five direct search providers:
Exa, Firecrawl, Parallel, Tavily and TinyFish.

Create the private template with `harmony --operator-init-websearch-keys`
and edit `~/.pi/harmony/websearch-keys.toml` in a trusted local editor.
Uncomment only the providers you use and replace their empty values.
Keep the file owner-readable/writable only (mode `0600`); do not paste
keys into Pi, shell arguments, project settings, or a Git repository.
The separate file does not change `preferences.toml`. Harmony no longer
reads `HARMONY_TINYFISH_API_KEY`; move that value manually if you used it.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HARMONY_WEBSEARCH_MODE` | `disabled` | Select `disabled`, `exa`, `firecrawl`, `parallel`, `tavily`, `tinyfish`, `auto` or explicitly `codex`. Unknown values disable search. |
| `HARMONY_WEBSEARCH_ORDER` | `firecrawl,tinyfish,exa,parallel,tavily` | In auto mode, ordered comma-separated list. Invalid, duplicate or empty entries disable search. An enabled Codex fallback always comes last. |
| `HARMONY_CODEX_BIN` | unset | Absolute path to your trusted local Codex executable, outside the project. Setting this opts in to the fallback in auto mode. |
| `HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST` | unset | Set to `1` to permit TinyFish requests that may be billed. A key alone does not enable them. |

Exa, Parallel, Tavily and TinyFish need their own key. Firecrawl can still
search anonymously when its key is absent. Keyed providers may charge
the configured account. An invalid key file disables search. Auto mode
only falls back on rate-limit or quota exhaustion, not on authentication
errors, timeouts, invalid responses or empty results. A fixed provider never
falls back. Endpoints are fixed and redirects disabled.

The Rust backend reads the file and uses the key only for the selected
provider. Pi receives configuration status and filtered results, not the
key. The file is plain text and is not a vault against programs running
as your Unix user. Close any trusted shell sessions before setting up keys;
Harmony Terminal requires isolation while the file exists. Native Pi
tools and unrestricted third-party extensions are outside that protection.

## Optional Codex fallback with Luna

Sign in to your installed Codex CLI with your ChatGPT subscription, then
launch Pi with `HARMONY_WEBSEARCH_MODE=auto` and `HARMONY_CODEX_BIN` set
to the absolute executable path. No Codex token belongs in
`websearch-keys.toml`. Harmony checks eligibility through Codex's local
app-server account interface; free, unknown, and API-key accounts are not
accepted. Some plans or workspaces may still restrict model access.
If your Codex home has global agent instructions, use a separate
`CODEX_HOME` outside the project, sign in there with the same subscription,
and use that same `CODEX_HOME` to launch Pi. Harmony does not copy your
credentials or send your Codex home instructions to the search turn.

Codex is last in auto mode. It is available only when at least one direct
provider is eligible and is tried only when all eligible direct providers
were approved for that query and reported quota exhaustion. A rate limit (429) alone, missing keys, empty results,
authentication errors or timeouts never trigger this fallback. Setting
`HARMONY_WEBSEARCH_MODE=codex` intentionally tests Codex alone.

Pi always asks before sending a query that may reach Codex, even in
permissive mode. The fallback starts a separate ephemeral
`gpt-6-luna` turn in a temporary directory, using Codex's own web search
and account limits. It receives only the search prompt from Harmony, not
Pi history or workspace files. Luna may rephrase the search or open result
pages. If Luna is unavailable, Harmony does not select another model.
Code Mode does not expose this fallback.

For two or three independent public lookups, use one
[reviewed Code Mode batch](codemode.md#approve-a-fixed-batch). Do not group
direct search and fetch calls in the same model response. Codex search and
redirects keep their individual reviews.

## Review a search

`harmony_websearch` shows the exact trimmed query and possible providers.
When a review is required, it waits for an explicit decision while the turn
remains live. It sends only the provider IDs in the validated request plan. If availability changes, Harmony searches
only within the reviewed list or fails without sending the query. Older
Harmony binaries reject this additional field instead of dispatching.
The network
time limit starts after approval; Pi allows up to 14 seconds for direct
search or 59 seconds when the reviewed plan includes Codex. The query may be retained in Pi history, so do not include secrets.
Results are marked as untrusted evidence. See [permissions](../reference/permissions.md).

## Fetch a known URL

Launch with `HARMONY_WEBFETCH_ENABLED=1`, then ask Pi to read a specific
public HTTPS URL. Review the canonical URL, including any query string.
Do not include secrets: tool arguments can remain in history even if you
cancel. Available formats are `markdown` (default), `text` or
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
