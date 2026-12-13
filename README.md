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

Loading the extension does not send a search. Pi shows the exact query and possible configured providers for approval before every submission. Headless Pi cannot send queries through this adapter. Approval expires after 90 seconds. Both web tools label their outputs as untrusted external evidence. After approval, `harmony_websearch` sends only its `query` to the permitted provider; the tool returns source links and excerpts as external data. It does not open the returned URLs. The `harmony_status` extension remains independently loadable from `pi-package/extensions/status.ts`.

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

Each request has `id` (string), `version` (`1`), `operation` (string), and optional `params`. Each input line produces one response. Results use `status: "ok"` and `result`; errors use `status: "error"` and `error`.

Both directions allow up to 64 KiB of UTF-8 per complete JSON object, including its envelope but excluding the trailing LF. A malformed or oversized request returns `invalid_request` with `id: null`. An oversized response is replaced by a `limit_exceeded` error and keeps the request ID if the error fits, otherwise it sends `id: null`. Neither case ends the stream. Pi checks the serialized request before launching the backend and uses short wire IDs; terminal keeps one stream open for its Pi session. `status` and `capabilities` still work without `params`.

### `websearch.providers`

List providers and local availability without making network requests.

| Field | Type | Meaning |
| --- | --- | --- |
| `result.providers[]` | object | Provider `id`, display `name`, and `state`: `available`, `disabled`, or `not_configured`. No keys or connectivity check. |

```jsonl
{"id":"list-1","version":1,"operation":"websearch.providers"}
```

### `websearch.query`

To read a known URL instead of searching, use [web fetch](docs/webfetch.md).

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

TinyFish omits `published_at` for unsupported dates, including leap seconds and dates whose UTC year is outside 0000–9999. The rest of the hit is retained.

A confirmed empty search returns `results: []`. Search errors use `invalid_request`, `provider_not_available`, `search_disabled`, `rate_limited`, `quota_exhausted`, `authentication_failed`, `timeout`, `transport_error`, `invalid_provider_response`, or `providers_exhausted`. A rate-limit error can include `error.data.retry_after_seconds` (60 seconds if no valid `Retry-After` was supplied). Errors never include provider response bodies or keys.

The backend allows 12 seconds total, at most 5 seconds per attempt, and reads at most 256 KiB per HTTP body. Pi allows 14 seconds for search, keeps 5 seconds for status, cancels the child on abort, and limits JSONL responses to 64 KiB.

### `fs.list`, `fs.find` and `fs.grep`

See the [workspace discovery reference](docs/discovery.md) for path scope,
parameters, ignore rules and limits.

### `patch.check_syntax`

Parse the patch text and report the operations in input order. This does not
open files, check paths or context, assess permissions, or apply anything.

| Field | Type | Meaning |
| --- | --- | --- |
| `params.patchText` | string | Full text in Harmony's patch dialect. |
| `result.operations[]` | object | `kind` (`add`, `update`, `delete`, or `move`), unverified `path`, and one-based `line`. Moves include `to`; updates and moves include `hunks`. |

```jsonl
{"id":"patch-1","version":1,"operation":"patch.check_syntax","params":{"patchText":"*** Begin Patch\n*** Add File: notes.txt\n+Example\n*** End Patch"}}
```

Use `*** Begin Patch` and `*** End Patch` around one or more file directives:
`*** Add File: path` with `+` lines, `*** Delete File: path` without a body,
or `*** Update File: path` with explicit `@@` hunks and space, `-`, or `+`
prefixed lines. An update may begin with `*** Move to: path`; a move can
omit hunks. An insertion-only hunk requires `*** End of File`. LF and CRLF
patches work; shell wrappers and environment headers are not supported.

Grammar errors return `invalid_patch` with `error.data.line`. The check also
rejects more than 128 file operations. The complete response is subject to the JSONL limit. In Pi, load
`pi-package/extensions/patch.ts` to use `harmony_check_patch_syntax`.

### `patch.preview` and `apply_patch`

Review and apply an exact text patch in a trusted Linux project directory.
The preview checks file contents and emits a diff for every planned operation
without writing. It is separate from `patch.check_syntax`, which opens no files. Writes are
disabled by default: the operator must set `HARMONY_APPLY_PATCH_TRUSTED=1`
and set `HARMONY_APPLY_PATCH_ROOT` to an absolute project path other than
`/`. Neither JSONL nor a model tool argument can select or authorize a root.
Capability discovery lists the operation even when it is disabled; Pi only
registers `harmony_preview_patch` and `harmony_apply_patch` when launched
with the opt-in and root. The apply tool displays the entire preview in
pages and requires the operator's explicit approval before spawning a write.
Without a dialog-capable Pi session it cannot write.

```sh
HARMONY_APPLY_PATCH_TRUSTED=1 HARMONY_APPLY_PATCH_ROOT="/absolute/project/path" \
  HARMONY_BIN="$PWD/target/debug/harmony" \
  pi -e ./pi-package/extensions/patch.ts
```

Use this only for a repository you trust and control. It is **not a sandbox
against other processes**: the operator must prevent concurrent directory
relocation outside the authorized root. Harmony serializes only its own
writers, and a non-cooperating editor can race a final preimage check. Do not
opt in for workspaces shared with untrusted processes or users.

| Field | Type | Meaning |
| --- | --- | --- |
| `params.patchText` | string | Required; a complete `*** Begin Patch` / `*** End Patch` patch with relative paths. Extra parameters are rejected. |
| `params.approval` | string | Required only for `apply_patch`; copy the exact `patch.preview` response's `result.approval` after operator approval. |
| `result.diffs[]` | object | Per-operation `change` and unified diff text (or a directory creation description). Returned by preview and successful application. |
| `result.changes[]` | object | Apply only: changes in order with `kind` (`created_directory`, `added`, `updated`, `deleted`, `moved`) and `path`. For moves, `from` is the source. |

```jsonl
{"id":"preview-1","version":1,"operation":"patch.preview","params":{"patchText":"*** Begin Patch\n*** Update File: src/main.rs\n@@\n-const LIMIT: usize = 8;\n+const LIMIT: usize = 12;\n*** End Patch"}}
```

For a direct JSONL client, present `result.workspace` and all `result.diffs`
to the operator first. Then send the same `patchText` with operation
`apply_patch` and `params.approval` set to the identifier from the preview.
The identifier binds the patch, workspace, file identities and planned bytes;
it is not an authentication credential. A direct client is responsible for
obtaining genuine human approval. Oversized diffs must be split, not truncated.

#### Optional Rust formatting

Set `HARMONY_PATCH_RUSTFMT` to an absolute path to a trusted rustfmt executable
(for example, the result of `rustup which rustfmt`). Only surviving `.rs` files
touched by the patch are formatted. Formatting uses stdin/stdout, Rust edition
2024, and the default configuration, with per-file and batch time limits.
It runs on the planned bytes before preview, not as an unchecked write after
approval. Repository configuration and model arguments cannot supply formatter
commands. Any formatting failure prevents writes.

- `*** Add File: path` uses `+` lines and requires a new path. `*** Delete File: path` requires existing regular text. `*** Update File: path` uses `@@` hunks; an optional `*** Move to: path` directly after the update header can move with or without hunks. Add and move destinations can create missing parent directories. Preview lists them in the same approval, and apply creates them before the file operations. New directories use mode `0700` subject to umask; existing directories are left untouched. Moves never overwrite their destinations.
- Prefix unchanged, removed and added hunk lines with a space, `-` and `+`, respectively. `@@ exact anchor` starts searching after a unique anchor. Matching is exact and unique over the remaining original lines in that update. `*** End of File` makes the preimage a strict suffix; insertion-only hunks need this marker. Subsequent file operations see earlier planned changes.
- Existing UTF-8 text keeps BOM, LF/CRLF style and its final-newline convention where representable. Removing every line leaves an empty body. Mixed endings, binary content and an unrepresentable unterminated empty final line are rejected. New files use LF and mode `0600`; edits and moves preserve ordinary permission bits, owner, and group, not privileged bits. If required ownership cannot be set, the replacement is not installed.
- Limits: 24 file operations, 64 new parent directories, 512 UTF-8 bytes per relative path, 1 MiB per file, 8 MiB of retained preimages and postimages, and 32 MiB of context-scan budget (charged per hunk using the preimage size). The 64 KiB JSONL frame limit applies in both directions. Direct `apply_patch` request IDs are limited to 256 UTF-8 bytes before any mutation. Linux needs `openat2`, `/proc/self/fd` and filesystem support for confined, no-replace operations. Symlinks, hard links, special files, mount traversal and administrative paths such as `.git` are rejected. POSIX access ACLs, inherited default ACLs, and visible extended file attributes other than SELinux labels are refused rather than silently changed. A staged replacement must already have an identical SELinux label, or the original is left in place. The backend rejects unknown filesystems, case-folded
  parents, and directories whose flags it cannot query. Bytewise names such as
  `Note` and `note` remain distinct on supported directories.

| Error | Meaning |
| --- | --- |
| `invalid_patch` | Invalid argument, dialect, or text encoding/line endings. |
| `permission_denied` | No authorized absolute root, denied access, or unsupported safe filesystem operations. |
| `path_outside_workspace` | A forbidden path, link, mount traversal, or invalid file type. |
| `context_mismatch` / `ambiguous_context` | Hunk context was missing or matched more than once. |
| `conflict` | Path collision, stale preimage, missing expected file or directory, or a busy root. |
| `limit_exceeded` | A patch planning limit was reached. |
| `approval_required` | No valid preview identifier was supplied. |
| `stale_plan` | The regenerated plan differs from the approved one; preview again. |
| `formatter_failed` | The optional Rust formatter failed; nothing was written. |
| `io_error` | Filesystem failure without a reported applied change. |
| `partial_apply` | Writes started and left changes: `error.data.completed` is the completed prefix, including any directories already created; `error.data.failed` identifies the operation, `step`, underlying `code`, and whether its move destination was already written. |

Every operation is planned before any write; a late context failure changes no
file. A per-root process lock serializes Harmony writers, and preimages are
rechecked before applying. External editors do not take that lock. Replacements
are atomic per file, not across the batch; a move creates its destination before
removing its source. Pi can cancel before spawning the process but does not kill
an in-flight mutation on abort, timeout, or response overflow. After partial or
unknown completion (including an externally killed process), inspect the workspace
before retrying. There is no global rollback or automatic retry.

## Terminal and replacement queue

The [terminal reference](docs/terminal.md) covers opt-in, the JSONL operations,
pipes, PTYs and session cleanup. See the [replacement queue](docs/roadmap.md)
for the remaining native Pi tools.

## Read workspace files

See the [read reference](docs/read.md) for text ranges, DOCX and PDF, image attachments,
workspace boundaries and Pi compatibility. Native Pi tools remain enabled
unless you explicitly exclude them.

## Verify offline

```sh
cargo fmt --all -- --check
cargo test --workspace --locked
cargo build --workspace --locked --examples
bun test pi-package/tests/apply-patch-client.test.ts
# Optional: verify the model-facing tool list against a local mock provider.
HARMONY_PI_CLI="$(command -v pi)" bun test pi-package/tests/vision-loadout.test.ts
```

For the Pi end-to-end test, point `PI_CLI` at a base Pi `dist/cli.js`. This loads the real extension in Pi with Bun and invokes it directly, using the Rust fixture executable instead of live providers or model inference:

```sh
sandbox=$(mktemp -d)
env -i PATH="$PATH" HOME="$sandbox" TERM=dumb PI_OFFLINE=1 \
  HARMONY_BIN="$PWD/target/debug/examples/websearch_fixture" \
  bun "$PI_CLI" --no-session --no-extensions --mode rpc \
  -e "$PWD/pi-package/tests/websearch-pi.ts"
```

The patch integration fixture exercises both disabled and enabled writes
against a temporary workspace on Linux. Use the same base Pi invocation with
`HARMONY_BIN="$PWD/target/debug/harmony"` and
`-e "$PWD/pi-package/tests/apply-patch-pi.ts"`; no global opt-in is needed.

For the terminal fixture, run base Pi from a temporary project directory
with `HARMONY_TERMINAL_TRUSTED=1`, `HARMONY_TERMINAL_ROOT="$PWD"`,
`HARMONY_BIN` pointing to the built Harmony binary, and
`-e /absolute/path/to/pi-package/tests/terminal-pi.ts`. The fixture checks
approval, PTY input, exit status and session cleanup without a model.

## Architecture

See [Architecture](docs/architecture.md) for layer responsibilities, dependency
direction, and how to add a tool or support another client.
