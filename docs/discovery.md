# Workspace discovery

List entries, find paths, or match file content on Linux. Paths are relative
to the backend working directory and subject to [workspace policy](read.md#workspace-boundary).
Discovery does not traverse symlinks or mounts. It excludes protected paths
and does not prompt when a rule requires approval.

- [List entries](#fslist)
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
partial page if the 100,000-entry or two-second scan budget is exceeded.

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
blocks a required ignore file, Harmony does not silently omit its rules.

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
