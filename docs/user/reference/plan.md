# Session plan in Pi

Enable `harmony_plan` with `HARMONY_ORCHESTRATION_ENABLED=1`. The tool
stores a checklist on the current Pi session branch. It does not schedule
work, execute steps, or provide authorization. The [persistent-goal design](../guides/persistent-goals.md)
covers cross-session records separately.

## Parameters

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `action` | string | yes | — | `"list"` or `"replace"`. |
| `revision` | string or null | for replace | — | Current revision from `list`, or null when there is no stored plan. Do not send it for `list`. |
| `steps` | array<object> | for replace | — | Entire checklist, up to 12 entries. Use an empty array to clear it. Do not send it for `list`. |

Each entry has a stable `id` (1–32 chars: lowercase initial, lowercase
letters, digits, hyphens or underscores after it), nonempty `text` (up to 160 UTF-8 bytes) and a
`status`: `pending`, `in_progress`, `completed` or `blocked`. IDs must be
unique. At most one step may be in progress.

```json
{"action":"list"}
```

If the result has no revision, the first replacement can be:

```json
{"action":"replace","revision":null,"steps":[{"id":"check-docs","text":"Verify the documentation examples","status":"in_progress"}]}
```

The result contains `steps`, `revision` and a status of `current`,
`updated`, `unchanged`, or `stale`. A stale revision returns the latest
plan without writing; reread it before deciding how to reconcile. Identical
steps do not create another entry.

## View and resume

The widget shows progress and up to four remaining steps. Use
`/harmony plan show` for the full read-only list. Switching branches or reopening
a session restores the checklist represented in its entries. A
`--no-session` launch does not persist it on disk.
