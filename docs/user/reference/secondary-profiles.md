# Secondary launcher profiles

Set `HARMONY_SECONDARY_PROFILES` to an array of 1–16 profile objects with
unique IDs, including when only one secondary is available. The JSON value
is capped at 16 KiB. Unknown fields and invalid entries prevent activation.
Follow the [launcher guide](../guides/secondary.md) to select a model and
grant job permissions.

- [Separate workspace baseline](#separate-workspace-baseline)
- [Profile fields](#profile-fields)
- [Example](#example)

## Separate workspace baseline

In the trusted launcher JSON `HARMONY_PERMISSION_RULES`, set
`secondary_baseline` to the name of an existing entry in `profiles`.
With that option, the worker's supported actions inherit `rules` and the
selected baseline profile, not the primary's own profile and session
overrides. The specialist's named profile and Markdown denials can only
restrict that ceiling. Managed denials and mandatory reviews still apply.
Saved approvals from the primary are never inherited.

The primary must still be allowed to delegate to that specialist or use
its specialized delegation mode. Direct secondary jobs and existing
Code Mode delegation use the same baseline for their snapshot reads.
Pyramidal child-primary workflows still use their existing parent
ceiling, including delegated Knowledge. Omitting `secondary_baseline`
keeps the existing primary-policy ceiling for ordinary secondary jobs. An unknown baseline name fails closed.
This setting does not expose any new tool or expand approved file roots.
Start a new primary session after changing the launch policy; saved
sessions remain bound to their original policy.

## Profile fields

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | ID of an operator-owned secondary Markdown definition. |
| `files` | array<string> | yes | — | Up to 32 unique eligible paths for snapshots or live Read. An empty array exposes no files. Each job selects up to four files, each up to 4 KiB. |
| `visual_path` | string | no | — | One exact relative `.png` path for the local preview pilot, up to 512 UTF-8 bytes. No globs or traversal. Separate from `files`; does not enable a secondary tool, send an image or grant Read/View. |
| `live_read` | boolean | no | `false` | Expose `harmony_read` to direct prompts for paths in `files`, in saved or ephemeral jobs; requires ordinary Read allow and operator approval of the exact text. Prior exchanges in saved children stay local. |
| `saved_knowledge` | boolean | no | `false` | Allow separately approved read-only Project Knowledge assignments in native children. Each record needs its exact latest revision; a different approved plan baseline is out of scope. Prior exchanges stay local, and no write or plan approval is exposed. |
| `code_mode` | boolean | no | `false` | Allow one reviewed foreground Code Mode calculation per direct assignment, subject to `code.execute` on `secondary`. Nested inputs can only return file text, MCP text or filtered listings, and Web evidence already approved and shared in that assignment. No new MCP or Web request is possible. |
| `mcp_resources` | array<object> | no | — | Up to eight distinct `{server, port, uri}` entries for a dedicated IPv4 loopback MCP server. Each name resolves to one port in the profile. Exact `docs://` text resources only, with `mcp.resource.read` policy and separate request and text review. |
| `mcp_list` | boolean | no | `false` | Allow one independently reviewed first-page listing of assigned text URIs from a configured local MCP server. Requires `mcp.resource.list` on the exact server and current `mcp.resource.read` for its assigned URIs. No templates or cursors. |
| `web_urls` | array<string> | no | — | Up to eight exact public HTTPS URLs for direct secondary Fetch. No credentials, nondefault ports, fragments or automatic redirects. Requires enabled Fetch, child policy and per-request review. |
| `web_queries` | array<string> | no | — | Up to eight exact public search queries (2,000 UTF-8 bytes each after trimming). Requires child policy, a configured direct provider and per-request review. No Codex fallback. |
| `skill_ids` | array<string> | no | — | Up to 16 exact Harmony skill IDs. With Skills enabled, direct jobs can request up to two exact-text reviews; no resource listing, scripts or inherited approvals. |
| `patch_targets` | array<string> | no | — | Up to 32 exact project-root file paths for reviewed, single-file updates. Requires Read, Patch syntax and Patch apply policy, plus a trusted patch root without an external formatter. |
| `terminal_commands` | array<string> | no | — | Up to eight exact single-line commands (1 KiB each). Requires isolated mode, execution and observation permission, then separate operator review. No project files are mounted. |
| `list_directories` | array<string> | no | — | Up to 32 exact directories relative to Pi's working directory for nonrecursive `harmony_ls` in ephemeral direct jobs. Use `.` for the Pi working directory. Both Read and Discover must allow the directory, its ancestors and each visible entry; saved approvals do not count. |
| `search_directories` | array<string> | no | — | Up to 32 exact, non-hidden roots for recursive `harmony_find` and `harmony_grep` in ephemeral direct jobs. Use `.` to search recursively from Pi's working directory, not `*`. This permission is independent of `list_directories`. |
| `question` | boolean | yes | — | Whether an unsaved assignment may ask one private free-text operator question. Effective delegation policy must permit `question` on `operator`. This does not enable forms, replay, or indirect questions. |
| `permission_profile` | string | no | — | Named launcher rule set that further restricts the active delegation ceiling. Must match the Markdown field when declared. |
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
