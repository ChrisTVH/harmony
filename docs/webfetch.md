# Fetch one public web page

Use web search to discover URLs and web fetch to read one known URL. The
OpenCode reference is its webfetch flow at commit `d98c6c183c`: validate
the target, obtain permission, bound the download, and present the result.
Harmony does not replicate its redirect behavior or Markdown converter.

## Enable in Pi

Launch from the Harmony checkout after building the binary:

    cargo build --locked
    HARMONY_BIN="$PWD/target/debug/harmony" HARMONY_WEBFETCH_ENABLED=1 pi

Without this opt-in, Pi does not register `harmony_webfetch`. Each call shows
the canonical URL and requires explicit approval before DNS resolution or HTTP.
There is no approval countdown. Cancelling or closing the session before
approval sends nothing.
Pi requires an interactive UI or a trusted RPC client that obtains real
operator consent. Query parameters go to the remote host after approval, and
tool arguments may be saved in Pi history even when rejected. Do not include
tokens or private data.

## JSONL operations

- `webfetch.prepare` accepts `{"url":"https://example.org/#section"}` and
  returns the canonical URL without the fragment. It makes no network request.
- `webfetch.get` accepts the URL and returns a bounded source preview by
  default, with `url`, `content_type`, `text`, `truncated`, and the trust
  label `untrusted_external`. Passing `"complete": true` starts a paged
  response with `offset`, `total_bytes`, and `next_offset`. Offsets
  are zero-based UTF-8 byte positions.
- `webfetch.next` accepts `{"offset": next_offset}` on the same JSONL
  connection. It only reads the cached body and does not contact the host
  again. A new get replaces the cached result.

The Pi adapter assembles the bounded document, extracts text on Bun, then
limits the output. HTML fails closed if the parser is unavailable or fails;
Pi does not silently return HTML source. The extractor skips script, style,
and explicitly hidden content without evaluating CSS or loading resources.
Text extraction and the provenance label do not eliminate prompt injection.
External content never confers approval to write, execute, or send data.
When Pi builds context, Harmony re-labels old web results and warns that
compaction and branch summaries may contain untrusted external evidence.
This works on resumed sessions even when fetching is disabled and does not
rewrite session files. It is a model-facing precaution, not an enforced
isolation boundary.

All operations require local opt-in. Direct JSONL callers must obtain
operator approval themselves; `prepare` is not an authorization token.

## Destination and output limits

Only HTTPS on port 443 with a public DNS hostname is accepted. Credentials,
literal IP addresses, local names, nonpublic/special-use address ranges, and
mixed public/nonpublic DNS answers are rejected. Harmony connects only to
validated DNS addresses while checking TLS against the original hostname.
It does not use proxies, retry a failed fetch, or follow redirects. These are
destination checks, not an OS-level network sandbox.

An eight-second deadline includes DNS and download. Fetches require a full
HTTP 200 response in one of the supported UTF-8 types. Compressed or binary
payloads are not accepted. Downloads are limited to 256 KiB. Wire pages have at most 36 KiB of encoded
text and end at a UTF-8 boundary. In Pi, presented text is independently
bounded after extraction, escaping, and indentation; it is marked incomplete
if clipped.
