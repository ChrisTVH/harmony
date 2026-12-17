# Use Project Knowledge

Project Knowledge keeps decisions and execution state with the project, not
with one session. It uses `.harmony/knowledge.sqlite3` at the verified project
root. Harmony creates a directory-local ignore rule; it does not untrack
files already in Git.

## Enable Knowledge

Start an interactive primary in a project using the
[Harmony launcher](setup.md#use-harmony-by-default-on-linux):

```sh
HARMONY_PROJECT_KNOWLEDGE=1 pi
```

The launcher needs a matching backend and a permission profile that allows
the requested Knowledge actions. The `knowledge` switch in
[preferences](../reference/preferences.md#features) must also be on. Turning
it off does not delete saved records. Without project Knowledge, the
[session Plan](../reference/plan.md) is a separate tool.

## Keep one source of project state

| Tool | Use it for | Active limit |
| --- | --- | --- |
| `harmony_notepad` | Decisions, rationale, and handoff observations | 200 notes; warns at 160 |
| `harmony_todo` | Backlog, execution tasks, and same-plan dependencies | 500 tasks |
| `harmony_plan` | Drafts, approved baselines, and material revisions | 500 plans |

Ask the primary to search before it creates a record. Search returns up to ten
short matches; the primary opens only what it needs. For example, ask it to
find the current release plan, reopen its approved baseline, and identify
ready tasks. A task with a cancelled or archived prerequisite is still blocked.

For a handoff, the primary attaches the relevant IDs and revisions. A
secondary sees only its reviewed scope and may write only when the assignment
and policy allow it. The receiving agent reopens the pinned records before
acting and reports affected IDs and revisions. The user-facing primary
presents the exact plan revision for operator approval.

To add a note yourself, run `/harmony knowledge observe release-checks`,
enter a title and observation, and review the text before saving. It becomes
a project note, not a personal Memory entry. Do not put credentials in it.

## Archive, restore, or purge

- `/harmony knowledge cleanup` previews project-wide changes for review.
- `/harmony knowledge archives` lists visible archived records.
- `/harmony knowledge restore note:release-checks` reviews one restore.

By default, completed and cancelled tasks qualify after 7 days, and inactive
unapproved drafts after 30 days. Notes are archived manually. Archived
records leave active lists, search, and active quotas. Restoring requires
space and the same authority as other record changes. The archive has its own
cap; reaching either cap never deletes a record.

The default recovery period is 30 days from archival. Permanent purge
requires operator confirmation. See [retention settings](../reference/preferences.md#knowledge_retention)
or the [storage and authorization contract](../../developer/design/project-knowledge.md).
