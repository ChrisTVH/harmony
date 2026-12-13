# Plan by session branch

Enable Harmony's experimental orchestration tools for one Pi launch:

    HARMONY_ORCHESTRATION_ENABLED=1 pi

`harmony_plan` maintains a checklist on the current Pi session branch. It does
not create persistent goals, submit background jobs, or grant tool permission.
The plan is stored in Pi session entries, not in a separate project file.

- `{"action":"list"}` returns the current steps and their revision; `null`
  means that the branch has no stored plan yet.
- `replace` takes the current `revision` and the complete `steps` list. Each
  step has a stable `id`, a short `text`, and a `status` of `pending`,
  `in_progress`, `completed`, or `blocked`. There can be at most 12 steps and
  one in progress. Replacing with an empty list clears the branch's plan.
- A stale revision returns the current plan without writing. A submission
  identical to the saved plan does not append a new entry.

The widget shows the completion count and up to four remaining steps.
`/harmony-plan` shows the full checklist in an interactive UI. Moving to
another branch or reopening a saved session restores that branch's plan.
A launch with `--no-session` does not persist it on disk.

To exercise plan updates, the widget, and a saved session against a local mock
provider:

    HARMONY_PI_CLI="$(command -v pi)" bun test pi-package/tests/plan-wire.test.ts
