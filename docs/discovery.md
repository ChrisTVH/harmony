# Workspace discovery

The Linux backend anchors reads to its current directory. Discovery never
traverses symbolic links or mounts and excludes `.git`. Set the process working
directory to the intended project, not your home directory. Pi registers
`harmony_ls`, `harmony_find` and `harmony_grep` through the discovery extension.

| Operation | Parameters | Results |
| --- | --- | --- |
| `fs.list` | Optional `path` (default `.`), `limit`, and `after` (a name from `next_after`). | One directory level, bytewise name order, including dotfiles except `.git`. Links are identified, not resolved. Non-UTF-8 names are skipped and counted. No ignore filtering. |
| `fs.find` | Required glob `pattern`; optional directory `path`, `hidden`, `limit`. | Workspace-relative regular file paths and a `truncated` indicator. |
| `fs.grep` | Required `pattern`; optional file or directory `path`, glob `include`, `literal`, `ignore_case`, `context` (0–5), `hidden`, `limit`. | Workspace-relative path, one-based line, matching text, surrounding lines, and truncation information. |

Glob patterns without a slash match basenames; other patterns are relative to
the search directory. Recursive searches ignore hidden entries by default and
use project and nested `.gitignore` rules, not per-user Git rules. A direct file
grep is explicit and does not apply ignore filters to that file. Directories
excluded by an ignore rule are not traversed. Search budgets limit the number
of scanned entries, recursion depth, elapsed work and returned bytes. Grep
skips binary, non-UTF-8 and oversized files, reporting a skipped-file count.
Narrow the path or include filter when results are truncated. Output and
matching are intentionally bounded, not a transparent wrapper for ripgrep.

Long matching lines return a UTF-8-safe excerpt around the first match.
`excerpt_byte_offset`, `match_start_byte`, and `match_end_byte` are zero-based
byte offsets into the full line (end exclusive). A match longer than the
excerpt may be only partly visible. The shared [workspace policy](read.md#project-and-sensitive-file-policy)
applies to discovery, including explicit paths.
