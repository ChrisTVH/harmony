# Secondary launcher profiles

Set `HARMONY_SECONDARY_PROFILES` to an array of 1–16 profile objects with
unique IDs, including when only one secondary is available. The JSON value
is capped at 16 KiB. Unknown fields and invalid entries prevent activation.
Follow the [launcher guide](../guides/secondary.md) to select a model and
grant job permissions.

- [Profile fields](#profile-fields)
- [Example](#example)

## Profile fields

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | ID of an operator-owned secondary Markdown definition. |
| `files` | array<string> | yes | — | Up to 32 unique eligible paths for snapshots or live Read. An empty array exposes no files. Each job selects up to four files, each up to 4 KiB. |
| `live_read` | boolean | no | `false` | Expose `harmony_read` to ephemeral direct prompts for paths in `files`; requires ordinary Read allow and operator approval of the exact text. |
| `list_directories` | array<string> | no | — | Up to 32 exact directories relative to Pi's working directory for nonrecursive `harmony_ls` in ephemeral direct jobs. Use `.` for the Pi working directory. Both Read and Discover must allow the directory, its ancestors and each visible entry; saved approvals do not count. |
| `search_directories` | array<string> | no | — | Up to 32 exact, non-hidden roots for recursive `harmony_find` and `harmony_grep` in ephemeral direct jobs. Use `.` to search recursively from Pi's working directory, not `*`. This permission is independent of `list_directories`. |
| `question` | boolean | yes | — | Whether a job may ask one operator question. Primary policy must also permit it. |
| `permission_profile` | string | no | — | Named launcher rule set that further restricts the primary policy. Must match the Markdown field when declared. |
| `proposal_targets` | array<string> | no | — | Up to 32 unique paths eligible for an inert patch proposal. Requires `delegate.propose` and `patch.syntax`. |
| `review` | boolean | no | `false` | Permit textual review of an exact candidate, subject to `delegate.review` and operator approval. |
| `json_check` | boolean | no | `false` | Permit the native JSON syntax check on separately selected snapshots, subject to `delegate.check`. |

Use exact paths relative to Pi's working directory, not globs or absolute
paths. Paths are limited to 512 UTF-8 bytes; empty, `.`, `..` and `.git`
components and control or formatting characters are rejected. Read policy and job
approval still apply. [Agent frontmatter](agents.md) can restrict a secondary
further; it cannot grant an action.

## Example

```json
[
  {"id":"reader","files":["README.md"],"question":true},
  {"id":"triage","files":[],"question":false}
]
```
