# JSONL v1

The local CLI processes requests sequentially on stdin. For each request it
writes one response on stdout and flushes it. The process ends at EOF. Treat
the connection as trusted; approval tickets and IDs are not credentials.

## Request

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Client correlation ID. Use a short unique value; mutation, terminal, read and web fetch routes impose a 256-byte cap. |
| `version` | integer | yes | — | Protocol version; send `1`. |
| `operation` | string | yes | — | Name from the operation catalogue below. |
| `params` | operation-specific | no | omitted | Arguments defined by the selected operation. |
| `require_policy` | boolean | no | `false` | Fail if the operator did not supply local policy configuration. Does not select a policy or grant access. |

Unknown request fields are rejected. The maximum size is 65,536 UTF-8
bytes for the **entire** JSON object in either direction, excluding the final
LF. After malformed or oversized input, Harmony emits `invalid_request`
with a null ID and continues at the next line. An oversized response becomes
`limit_exceeded` with the original ID if the error fits, or a null ID
otherwise. Do not retry mutations automatically after transport failures.

## Response

```jsonl
{"id":"ready","status":"ok","result":{"ready":true,"protocol_version":1}}
```

A success has `result`; a failure has `error` with a stable `code`, a
human-readable `message`, and optional operation-specific `data`.
Dispatch rejects unknown operations and unsupported protocol versions.

Both Pi clients validate the byte limit, UTF-8, response shape and matching
request ID before returning a result. A valid backend error stays distinct
from a transport failure. A malformed or unrelated reply closes a session;
if a patch was already sent, an invalid reply does not prove that nothing
changed. Verify the workspace before retrying.

## Operations

| Operation | Purpose |
| --- | --- |
| `capabilities` | List operation names, capability labels and backend features. No arguments; labels do not grant access. |
| `status` | Report local readiness and protocol version. No arguments or network access. |
| `permissions.check`, `permissions.primary`, `permissions.profile_exists`, `permissions.delegation_scope` | [Inspect the launch policy and verify the selected project](policy-protocol.md). |
| `fs.list`, `fs.list_prepare`, `fs.list_approve` | [List a directory or review one page](discovery.md). |
| `fs.find`, `fs.grep` | [Find paths or matching lines](discovery.md). |
| `fs.list_check_delivery`, `fs.find_check_delivery`, `fs.grep_capture`, `fs.grep_check_delivery` | Adapter support for scoped Code Mode discovery and receipt revalidation; not general operator tools. |
| `read.file`, `read.prepare`, `read.approve`, `read.continue` | [Read files, review protected reads and continue approved output](read.md). |
| `read.delegated`, `read.check_delivery` | Adapter support for authorized snapshots and reviewed delivery. |
| `external.prepare`, `external.read` | [Review and read separate external text](../../user/reference/permissions.md#skills-and-external-directories); consent and the single-use ticket belong to the same connection. |
| `patch.check_syntax`, `patch.preview`, `apply_patch` | [Inspect, preview and apply patches](patch.md). |
| `terminal.exec_command`, `terminal.prepare`, `terminal.check_prepared`, `terminal.exec_prepared`, `terminal.discard_prepared` | [Run or review an exact command](terminal.md). |
| `terminal.status`, `terminal.stop`, `terminal.write_stdin` | [Observe or control connection-local commands](terminal.md#status-and-operator-stop). |
| `checks.json_syntax` | [Check caller-supplied JSON without opening files](secondary-checks.md#native-jsonsyntax-contract). |
| `websearch.providers`, `websearch.query` | [List providers or send a search](websearch.md). |
| `webfetch.prepare`, `webfetch.get`, `webfetch.next` | [Review a URL, fetch it and page the cached result](webfetch.md). |

Keep one connection open for terminal sessions, directory-page reviews,
approved read fragments, and
web fetch continuation. The fallback `read.file` image cursor is separate from
approved-read continuation. [Questions](../../user/reference/question.md) and the [plan](../../user/reference/plan.md)
are Pi features, not JSONL operations.


Pi-compatible backends may add `standing` to an eligible Questions
policy check, text-read preparation or directory-list preparation. Its
`project` and `profile` identify the trusted launcher scope. This is
eligibility metadata, not an approval or a new route. Clients must still
authorize the exact operation and preserve any reviewed-delivery rules.
