# Workspace discovery

List entries, find paths, or match file content on Linux. Paths are relative
to the backend working directory and subject to [workspace policy](read.md#workspace-boundary).
Discovery does not traverse symlinks or mounts. It excludes protected paths
and only the exact listing described below can prompt. Recursive search
never requests approval.

- [List entries](#fslist)
- [Review one page](#review-one-directory-page)
- [Find paths](#fsfind)
- [Match lines](#fsgrep)

## `fs.list`

List one level in bytewise name order. Pi exposes this as `harmony_ls`.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `path` | string | no | `"."` | Directory to list. |
| `limit` | integer | no | `100` | Entries per page, 1–500. |
| `after` | string | no | — | Previous page's `next_after`; a single name, at most 255 UTF-8 bytes. |

```jsonl
{"id":"listing","version":1,"operation":"fs.list","params":{"path":"docs","limit":20}}
```

The result provides `path`, `entries` with `name` and `kind`,
`next_after` (null at the end) and `skipped_non_utf8`. Entries may be files,
directories, symlinks or other types. Symlinks are identified, not resolved.
Dotfiles are eligible, but protected names remain hidden. This operation does
not apply Git ignore rules. It fails instead of returning an unordered
partial page if the 100,000-entry or two-second scan budget is exceeded. Pi rejects a
response outside the requested directory or page, or with an invalid cursor.
Find and grep results must stay within the requested search scope.

## Review one directory page

If the selected directory itself requires a `discover` approval, Pi can
ask to send one nonrecursive page to the selected model. The review shows
the exact directory, cursor, entry limit and destination, not the entries.
Existing read rules and ancestor permissions must already allow access;
the review only settles discovery for the selected directory. Protected
names and children with their own disallowing read or discovery rules
remain hidden. A continuation still requires its own approval. There is
no grant for file contents, child directories, `find` or `grep`.

| Operation | Input | Result |
| --- | --- | --- |
| `fs.list_prepare` | Same parameters as `fs.list` | Returns `review_id`, `workspace`, `path`, `limit` and `after`, without enumerating entries. |
| `fs.list_approve` | Only `review_id` | Consumes the pending review and produces the same page shape as `fs.list`. |

The review is single-use and connection-local. If another operation starts
on that connection, the pending listing is discarded. The backend checks
the directory's identity and metadata again before and after listing.
If the directory changes, request a fresh review. This is not an immutable
snapshot. A direct client must obtain real operator consent before invoking
the approval route. Limits and filters are the same as for normal listing.

An approved page goes once to the verified model and endpoint. Pi stores
only a receipt, not the entry names or cursor from the result. This does
not erase ordinary allowed listing output, model quotes, or data already
received by a provider.

## `fs.find`

Find regular files by glob. Pi exposes this as `harmony_find`.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `pattern` | string | yes | — | Glob; a pattern without a slash matches basenames. |
| `path` | string | no | `"."` | Directory from which to search. |
| `hidden` | boolean | no | `false` | Include hidden entries where other rules permit them. |
| `limit` | integer | no | `100` | Maximum returned paths, 1–500. |

```jsonl
{"id":"find","version":1,"operation":"fs.find","params":{"pattern":"*.rs","path":"crates"}}
```

Returns workspace-relative `paths` and `truncated`. A slash-containing
pattern is relative to the search directory. Recursive searches honor
project and nested `.gitignore` files, not per-user Git ignores. If policy
blocks a required ignore file or the file cannot be verified as a safe
regular file, the search fails with `ignore_policy_unavailable`. Only a
missing file is optional. Malformed or oversized rules yield `invalid_ignore`.

When `truncated` is true, `fs.find` and `fs.grep` report a
`truncation_reason`. For `result_limit`, increase the result limit within
the allowed range. For `response_bytes`, request fewer or smaller results.
For `entry_limit`, `depth_limit`, `deadline` or `scan_bytes` (grep only),
narrow the search to a smaller subtree.

## `fs.grep`

Match text in files. Pi exposes this as `harmony_grep`.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `pattern` | string | yes | — | Regular expression or literal search text. |
| `path` | string | no | `"."` | File or directory to search. |
| `include` | string | no | — | Limit matches to files matching this glob. |
| `literal` | boolean | no | `false` | Treat the pattern as text, not regex syntax. |
| `ignore_case` | boolean | no | `false` | Match without case sensitivity. |
| `context` | integer | no | `0` | Surrounding lines on each side, 0–5. |
| `hidden` | boolean | no | `false` | Include hidden entries during recursive search. |
| `limit` | integer | no | `100` | Maximum returned matches, 1–500. |

```jsonl
{"id":"match","version":1,"operation":"fs.grep","params":{"path":"crates","include":"*.rs","pattern":"fn main","literal":true}}
```

Recursive searches use the same ignore rules as `fs.find`; an explicitly
named file does not apply those ignore rules. The response includes
`matches`, `skipped_files`, and `truncated`. Binary, invalid UTF-8 and
oversized files may be skipped. Long matching lines include a UTF-8 excerpt
and byte offsets into the full line: `excerpt_byte_offset`,
`match_start_byte`, and exclusive `match_end_byte`. Narrow a truncated
search rather than treating the result as exhaustive.
