# Web fetch

Read a known public HTTPS URL after explicit review. Set
`HARMONY_WEBFETCH_ENABLED=1` in the launcher to enable the backend routes and
the Pi tool `harmony_webfetch`. They are disabled by default.

## `webfetch.prepare`

Validate and canonicalize `url` without DNS or HTTP. The result contains
the canonical URL without its fragment. The required `url` string has the
same 2,048-byte cap as a fetch. This is a preview, not an approval.

```jsonl
{"id":"preview","version":1,"operation":"webfetch.prepare","params":{"url":"https://example.org/#about"}}
```

## `webfetch.get`

Fetch the approved URL once.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `url` | string | yes | — | Public HTTPS URL, up to 2,048 UTF-8 bytes. |
| `complete` | boolean | no | `false` | Start a paged response instead of a single bounded preview. |
| `format` | string | no | `markdown` | Prefer `text`, `markdown` or `html` in the Accept header. Rust returns the source text without a leading UTF-8 BOM. |
| `timeout` | integer | no | `30` | Network deadline in seconds, from 1 to 120. |
| `report_redirect` | boolean | no | `false` | Report a redirect as `{url, redirect_url}` after validating the proposed HTTPS URL, without contacting it. |

Both modes return the canonical `url`, `content_type`, `text`, and trust
label `untrusted_external`. Preview mode reports `truncated`; paged mode adds `offset`, `total_bytes` and `next_offset`. A direct client
must obtain consent for the canonical destination before invoking this
operation. Pi shows that destination, including its query string if present.
A rejected URL can still appear in Pi history; do not pass secrets.
A reported redirect has no body or continuation cursor. A client must
validate and independently authorize its exact target before making a new request.

## `webfetch.next`

Send the previous `next_offset` as the integer `offset` on the same
connection. Offsets are zero-based UTF-8 byte positions. Both offsets and
`total_bytes` refer to the text after removal of one leading UTF-8 BOM.
Stop at a null
`next_offset`. Continuation reads the cached body without contacting the
remote host. A new fetch replaces the cache.

## Destination and content checks

Harmony accepts public DNS hostnames over HTTPS on port 443. It rejects
credentials, literal addresses, local names and DNS answers containing
nonpublic addresses. Connections use the validated addresses and verify TLS
against the original hostname. Harmony does not use configured proxies,
follow redirects, or retry the request. These checks are not OS isolation.

The backend deadline includes lookup and download. A document response must be
HTTP 200 and uncompressed, with one unambiguous Content-Type header.
For non-200 responses other than redirects, `http_status` errors include
only the numeric status in `error.data.http_status`, not remote messages,
headers or body content. Accepted UTF-8 content types are plain
text, Markdown, HTML, and XHTML. The download limit is 256 KiB; a wire page
carries up to 36 KiB of JSON-encoded text.

Pi assembles the bounded document and supports `markdown` (default),
`text` and `html`. It converts HTML to readable text or basic Markdown
with headings, lists and links. Requested HTML source and Markdown are
shown as literal data. Pi does not execute scripts, load resources or
visit links in the response. It does not substitute source if extraction
fails. Output has its own presentation limit and marks truncation.

An interactive Pi fetch may request a redirect hint. Each hop requires a
new human review of the exact normalized destination, even in permissive
mode. Cycles and more than ten hops are rejected. The network budget is
shared across hops but excludes operator review. Code Mode keeps its
approved URL fixed and does not request redirect hints. Harmony permits only public HTTPS, uses a fresh review per hop, and does not
retry. All delivered results
remain untrusted evidence.
