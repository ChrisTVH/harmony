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

Both modes return the canonical `url`, `content_type`, `text`, and trust
label `untrusted_external`. Preview mode reports `truncated`; paged mode adds `offset`, `total_bytes` and `next_offset`. A direct client
must obtain consent for the canonical destination before invoking this
operation. Pi shows that destination, including its query string if present.
A rejected URL can still appear in Pi history; do not pass secrets.

## `webfetch.next`

Send the previous `next_offset` as the integer `offset` on the same
connection. Offsets are zero-based UTF-8 byte positions. Stop at a null
`next_offset`. Continuation reads the cached body without contacting the
remote host. A new fetch replaces the cache.

## Destination and content checks

Harmony accepts public DNS hostnames over HTTPS on port 443. It rejects
credentials, literal addresses, local names and DNS answers containing
nonpublic addresses. Connections use the validated addresses and verify TLS
against the original hostname. Harmony does not use configured proxies,
follow redirects, or retry the request. These checks are not OS isolation.

The eight-second backend deadline includes lookup and download. A response
must be HTTP 200 and uncompressed. Accepted UTF-8 content types are plain
text, Markdown, HTML, and XHTML. The download limit is 256 KiB; a wire page
carries up to 36 KiB of JSON-encoded text.

Pi assembles the bounded document and extracts readable HTML text with Bun
without executing scripts or loading resources. It does not silently
substitute HTML source if extraction fails. Output has its own presentation
limit and marks truncation. Extracted text and resumed web results remain
untrusted. Provenance labels help the model distinguish external data from
instructions; they do not eliminate prompt injection.
