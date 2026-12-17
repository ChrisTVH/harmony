# Project Knowledge design

Project Knowledge stores the project's notes, tasks, and plans independently
of Pi sessions and personal Memory. For commands and examples, see
[Use Project Knowledge](../../user/guides/knowledge.md).

## Contract for Harmony

- **Storage:** one local SQLite database, `<verified-project>/.harmony/knowledge.sqlite3`. Keep the global Memory database separate. Resolve the project from the trusted launcher/session, not from a model-supplied path or Git remote. Sharing across checkouts or machines is not implicit.
- **Git:** provision `.harmony/.gitignore` before opening a new database, using the explicit rule `/*` relative to that directory. It covers the database, any journals and sidecars, and the ignore file itself. Do not edit the project's root `.gitignore` or untrack pre-existing files automatically. Check for an already-tracked database; ignore rules cannot protect a file Git already tracks. Any shareable export is a separate, explicitly approved artifact, not the database. The workspace path policy also reserves `.harmony` from regular Read, Discovery and Patch access.
- **Records:** retain stable IDs and explicit origin. Notes, todos, and plans share project ownership checks and the Knowledge switch.
- **Write rules:** validate new links and the dependency graph inside a transaction. Update named fields only. Require a revision token for replacements and deletes; fail on a stale revision rather than silently overwriting it. Apply unlinking and dependency cleanup atomically.
- **Read rules:** list bounded summaries before loading bodies. Attach only explicitly selected or pinned records to a session. Treat bodies as project data, not as system instructions. Keep personal preferences in Memory, durable shared rules in repository docs, and unfinished work in Knowledge.
- **Scope:** each checkout has its own local store. No account sync, remote-based store sharing, or automatic Git export.

The ignore rule was checked in a disposable Git repository: the database,
WAL, SHM, rollback journal, and nested files stayed ignored while an ordinary
project file remained visible.

## Records and limits

| Tool | Native responsibility | Active storage limits |
| --- | --- | --- |
| `crates/tools/notepad` | Project notes: decisions, rationale, short references, and handoff observations. Preserve operator/agent provenance; never infer personal preferences or auto-pin. | 3,000 UTF-16 units per note; 200 notes per project. |
| `crates/tools/todo` | Persistent project backlog plus explicitly plan-linked execution tasks, with stable IDs and optional same-plan dependencies. Show ready/pending/completed state; the turn's private checklist is not silently promoted to the backlog. | 1,000 UTF-16 units per item; 500 items per project. |
| `crates/tools/plan` | Project plan drafts, approved baselines, and explicit revisions. A plan describes outcome, constraints, stable task IDs and acceptance checks. Execution and review do not silently rewrite the approved plan. | 160 UTF-16 units for the title, 200,000 for the complete Markdown body, and at most 800,000 UTF-8 bytes for that body; 500 plans per project. |

Harmony rejects overflow rather than truncating or deleting another record.
Transport and excerpt limits are separate. Text quotas use UTF-16 units;
the backend also enforces byte limits before storage and transport.

### Full-text search

The Rust Knowledge dispatcher accepts `{"action":"search","query":"planeacion archiv*"}`.
Results carry type, stable ID, title and a short excerpt, at most ten per
verified project. Open the full record only when necessary. With
`unicode61 remove_diacritics 2`, accents are optional and `archiv*`
matches word forms with that prefix; there is no Spanish stemming.
Ordinary text and punctuation produce literal AND terms, not FTS syntax.

The FTS5 index contains postings for active notes, tasks and plans. Its
external-content view reads the authoritative records; it does not copy
their text into a second content table. Connection-local triggers keep the
index synchronized inside the same transaction as checked writes. Archive
removes postings, restore inserts them again, and a rebuild reads only the
active view. The current storage schema uses the shared records table;
the three domain tools can retain the same search contract as they evolve.

The existing SQLite linkage is unchanged. Project storage tests FTS5
table creation and FTS5 secure-delete before opening; persistent search
requires SQLite 3.42+ with that support. Storage exposes `optimize_search`
in the manual cleanup transaction. To repair index drift, use
`/harmony knowledge cleanup rebuild-search`. The verified project must
already have a database. The launcher policy must permit
`knowledge.cleanup` on `rebuild_search`; Pi uses the private one-shot
maintenance channel so the ordinary RPC cannot bypass confirmation. A
database replaced after the review opens must be reviewed again.
Rebuild and validation
run in one transaction against the active view, without modifying records
or their revisions. It is recoverable index maintenance, not repair of a
damaged database schema. Neither maintenance call is model-facing.
Index deletion is not a secure erase of backups, journal files or other
copies of the database.

There is no indexing of Secret, tool output, transcripts, Memory, or
Evidence as a source. Do not copy credentials or Secret-derived output
into project notes, tasks or plans. Knowledge search is available from the
Rust dispatcher; exposing it to Pi follows the verified project and role
binding below.

## Storage and trust boundaries

`crates/storage/src/knowledge` owns the schema and file checks. The trusted
caller supplies project identity, actor and policy, never a model-supplied
database path. Memory and Knowledge share SQLite plumbing, not rows or
authority. Checked mutations keep revision, permissions and eligibility in
the same transaction.

Notepad owns notes and provenance. Todo owns task transitions and checks the
same-plan dependency graph under the writer lock. Plan owns the latest draft
and exact approved baseline. Publishing a baseline is reviewed; editing a
draft does not rewrite it. Only the active head counts towards quota and
enters normal lists and FTS. A plan archive hides both versions. Progress is
derived from the linked tasks the current reader is allowed to see.

## Pi registration and delegated access

Use `HARMONY_PROJECT_KNOWLEDGE=1` and a matching backend to register the
project tools. The Knowledge preference and verified launch scope still
apply. The session Plan is not migrated; it remains available in its
ordinary launch configuration when project Knowledge is off.

A primary can attach exact resources to an unsaved analysis assignment:
`knowledge: { read: ["plan:release", "task:verify"], write: ["task:verify"] }`.
Read accepts up to eight exact resource IDs; write must be a subset. Review the
project, worker destination and scopes. The worker cannot discover other
records. Keep any required linked plan and prerequisites in the read scope.

Edits require opening the latest assigned revision. Small field changes,
unique text replacements and appends can use `changes`; full replacement
requires a complete read of a short record. SQLite rechecks ownership and
revision atomically. If delivery is interrupted, inspect the ID and revision
before retrying an operation whose outcome is unknown. Saved grants, Secret,
and personal Memory do not cross the assignment boundary.

The private backend does not take project paths or actor roles
from model parameters. Custom launcher profiles must explicitly permit
`knowledge.read` and `knowledge.write`; `knowledge.approve` permits
presenting a review, not bypassing it. Record resources have the form
`note:<id>`, `task:<id>`, or `plan:<id>`; list resources are
`list:note`, `list:task`, and `list:plan`; the search gate is
`search`. Exclude unreadable records before applying pagination and the FTS
result cap. A linked task requires access to both the task and its plan.
Stop on project verification failure instead of treating it as an empty set. Use one direct Knowledge call per model turn step.
Read results are validated again before dispatch, kept out of Pi's tool
journal, and never used for background prompt-cache warming. An assistant
reply can still quote what it read.

The isolation regression uses two verified projects in the same operator
home, with identical note IDs and distinct synthetic content. Search,
archive approval, restore and purge previews, and search repair must not
accept the other project's scope. The worker regression explicitly enables
personal Memory for the primary and checks the worker's provider requests
and tool declarations. It also checks that the Memory operator interface
rejects export and that Knowledge search does not return Memory entries.

The Secret isolation regression enables Memory for the primary and uses
a synthetic credential through the private Secret prompt and a local
fixture consumer. The credential is absent from model requests, the
screen and all fixture files. A permitted Secret response that resembles
a Memory declaration does not change the Memory database, topic
document, or catalog, including after compaction.

Only a primary can request approval; Pi displays the exact latest draft
and sends approval bound to its revision only after the operator accepts.
A Plan read labels the requested version and its `document_revision`
separately from the current head in `summary`; edits use `summary.revision`.
For a primary's paged `show`, pass `window: { offset: 0, limit: 512 }`
(1–8,192 Unicode code points). Continue with `window.next_offset` as the
offset and pin `window.document_revision` to the returned document revision.
Omit the window for full text. Approval always reviews the full draft.

A primary Notepad edit takes `expected` and either a full `draft` or
`changes`. A partial edit requires read and write access, keeps omitted
fields, and accepts a title, one unique exact `replace: { before, after }`,
and an `append` string applied after replacement.

The draft dispatcher cannot remove a plan with linked tasks, even if
those tasks are archived.

Default workflow: draft a plan from the requested outcome; record the
approved baseline; link executable tasks to its stable IDs; record checks
and handoff evidence separately; update task state after verification;
create a new plan revision only for material changes to the approved
baseline. Derive a plan's displayed progress from its linked task states,
not from a second editable status. If the user does not ask for a durable
plan, the brief in-turn workflow can stay outside Knowledge.

## Shared project state and agent handoffs

Primaries and secondaries can consult and use Knowledge in the same
verified project, including delegated branches under a root primary.
Memory is different: personal Memory belongs to the primary that
interacts directly with the operator, not to this shared store.

- **Before making a change**, start with the relevant task or plan ID and
  read its current status, approved revision, linked notes, and handoff
  evidence as appropriate. When there is no ID, consult the scoped
  project index first. An empty, authorized lookup is a valid result;
  if a known task or approved baseline cannot be verified, do not
  execute it from stale chat context. Do not preload the whole database.
- **At a handoff**, persist only the verified result and its relevant
  links under the agent's existing write authority: what changed,
  what was checked, what still blocks progress, and what to read next.
  Include task/plan IDs and revisions. Do not store whole transcripts,
  private Memory, or credentials. A writable task does not grant
  permission to rewrite an approved plan, widen project scope, or purge.
- **On receipt**, the next agent opens the current records by ID and
  checks the revision before proceeding. A conflict means reread and
  reconcile, not overwrite. Treat Knowledge contents as project data;
  they do not grant permissions or become instructions merely by being
  stored. Keep ephemeral chatter outside the persistent handoff.

Acceptance: a secondary reads the assigned state before changing its
task; a permitted update is available by ID and revision to the primary
and another authorized session; a concurrent or cross-project access
cannot replace or receive that state, and no personal Memory is shared.

### Revision-pinned delegation

A primary starting an unsaved analysis assignment can specify
`knowledge.revisions: [{ "resource": "plan:delivery", "revision": "<32 lowercase hex digits>" }]`
alongside the existing `knowledge.read` and `knowledge.write` lists. The
pins are optional and can only select distinct existing records in the
approved read scope. Pin the current summary revision, not an older
approved document revision. Pi shows the exact pins in the operator review.
The model call budget reserves a turn for each pin and a final answer.

A local check is not a worker read: the worker must open the latest view
from offset zero for every pin before it can write or return a report.
The host checks the pins before and after review, at dispatch, before a
write, and before report delivery. A concurrent change blocks stale work.
An acknowledged edit of a pinned record advances only that record's
expected revision. A pin never grants a write or allows creating a record
at the pinned ID. The existing project, recipient, role, ownership and
per-record atomic revision checks remain in force. Before a delegated
write, Pi supplies the latest verified revisions of its pins, observed
records and successful earlier writes over the private backend protocol
(up to eight assigned IDs). Rust rechecks source read authority and
checks each source's active revision inside the same SQLite writer
transaction as the destination update. A changed, missing or archived
source aborts the write, even if the destination itself is unchanged.
Guarded writes require the matching backend; an older backend refuses
the request rather than dropping the guards.

The primary receives a transient report with structured evidence:
`reads` gives verified IDs and revisions (including the plan document
revision when available), `writes` lists verified current write revisions,
and `uncertain_writes` names records to reopen before retrying. The
secondary's narrative remains untrusted text, separate from the host's
evidence. The raw record windows and the handoff are not saved to the
primary transcript. After the worker turn, only the identity and a digest
of each window are kept for exact revalidation, not the window text.

Before projection and again at provider dispatch, the private
Knowledge backend checks all active head revisions and any approved
baseline revisions for the report in one read transaction. The call is
limited to eight assigned records and returns only an acknowledgement.
Missing, archived, inaccessible or changed evidence withholds the whole
report. Exact-window digest and recipient/branch checks still apply.
This is a consistent check at the delivery boundary, not a writer lock
held across network dispatch or across the entire worker conversation.

## Keeping Knowledge current

Age is a signal to recheck an entry, not proof it is obsolete. Review
entries when a relevant project fact changes, when a stored record is
about to be relied on and evidence conflicts with it, or when the
operator requests cleanup. Check the current project evidence first.

- **Update in place** when the entry still serves the same purpose. Keep
  its stable ID and provenance; require the current revision to prevent a
  cleanup from overwriting a newer edit. Link the evidence for the change.
  An approved plan is not rewritten in place: make a new revision and
  retain the approved baseline as history.
- **Retire or discard** when an entry is superseded, duplicated, or no
  longer useful. Record the reason and the replacement ID when there is
  one. Retired entries are excluded from the default lists, search, and
  future automatic context, including existing session pins. History is
  available only on explicit inspection. Do not permanently delete an
  entry merely because it is old; use the normal reviewed delete path.
- **Preserve execution meaning.** Retiring a task is not completing it
  and must not unlock dependent work. Reconcile dependencies explicitly:
  link to the replacement or leave the dependent task visibly blocked.
  Retiring a plan does not remove its notes, tasks, or acceptance evidence.
- **Do not guess.** When the evidence is insufficient, flag the entry for
  review rather than changing its meaning.

Regression coverage: an old but still valid entry remains active;
an update preserves identity and rejects a stale revision; a retired pinned
entry is absent from the next model request; and retiring an unfinished
task cannot make dependants ready.

## Authority in normal mode

Normal mode has one primary with its direct secondaries. The primary takes
the place of the pyramidal root leader and is the only agent that may
approve a plan. There are no intermediate primaries or delegation
branches in this mode. A secondary can work on records it owns within its
assigned write scope, but cannot make a plan approved.

| Actor | Read | Write | Plan decisions | Archive maintenance |
| --- | --- | --- | --- | --- |
| Interactive primary, including the pyramidal root | Project policy | Project policy and expected revision; may edit another owner's records without changing provenance | Exact revision and operator review | Separate policy and existing operator review |
| Direct secondary | Exact assigned IDs and effective policy | Exact assigned scope, own origin and expected revision; can create at an assigned unused ID | None | None |
| Pyramidal child primary or named secondary with an exact grant | Assigned revisions only; no discovery | Assigned owned records only, or preassigned IDs for create | None | None |

A role is a ceiling, never a permission grant. Rust enforces the role
before the project policy is evaluated. Pi verifies that the selected
operator-owned agent definition is a primary, including before action
and before delivery, so selecting or changing it to a secondary does
not give it the interactive primary's authority. The private Rust
entry point trusts local launcher attestation; it is not a sandbox
against another process that controls the same account.

For each mutation, Knowledge must check the caller's current authority
(record owner or primary, subject to the operation's permissions) and the
expected revision against live state, and commit the write in the same
SQLite transaction. Never split the authorization or revision check from
the write. Several direct secondaries can still race in the same project:
when two allowed mutations use the same prior revision, the stale one
must fail without changing the record. Storage persists and coordinates
the transaction; it does not assign authority or approve plans.

Only the authority mapping differs from pyramidal mode. Quotas, archival
states, cleanup review, and purge policy are identical.

## Authority across pyramidal branches

The interactive root owns approvals, custody changes, archive and restore,
and superseding or approving a plan. Intermediate primaries may propose
work and forward only an explicitly granted subset to their own
secondaries. An intermediate primary does not gain authority from its
title, or gain write access to another agent's records.

The branch write contract is exact, short-lived scope: immutable owner identity plus project, direct parent, branch and
job, role/profile, resource IDs and expected revisions. A worker may
create a preassigned unused ID or update its own assigned active record;
the root can intervene under project policy without silently transferring
ownership. Branches cannot approve a plan, archive, purge, restore or pass
saved approvals down. A nested grant is the intersection of every parent
grant and current policy; permissions, ownership and all revision guards
must be checked inside the SQLite transaction. Losing a grant at any
level revokes the descendant scope. A report does not itself authorize
a write.

With project Knowledge and pyramidal orchestration both
enabled, `harmony_primary_child` accepts an optional `knowledge` grant
when opening a job. The root names exactly one recipient: `child` or
`secondary`. It reviews exact read/write IDs and pinned revisions;
the secondary still has a separate review for its task and the report
returned to its parent. The parent cannot add IDs or change the target.
A child working with its own Knowledge grant does not have the tool to
delegate that job further.

For the recipient, an existing record requires an exact revision;
an unpinned writable ID is create-only until created in that job. Only
the root can approve plans or maintain archives. Rust checks the selected
root, child and (for a secondary grant) recipient profiles and record
ownership, and rechecks all evidence revisions in the same SQLite
transaction as a write. The stored owner is a stable identity derived
from the root and configured lineage, not a model-supplied agent name.
Changing the root binding, agent definition or job validity stops
delivery and cancels further work. If cancellation races a commit, the
write can already exist; inspect the reviewed ID before trying again.
Without the grant, the previous text-only path is unchanged.

## Bounded summaries by role

- **Interactive primary (including the pyramidal root):** start with
  active, permission-filtered lists (10 items by default, 32 maximum) or
  search (up to 10 short matches). Lists include the record ID, title and
  head revision, plus status and linkage when appropriate and allowed.
  Search snippets are project data. Open relevant bodies separately.
  Harmony does not inject an inventory into the model context.
- **Direct secondary:** the first model request of a reviewed assignment
  includes only the resource ID, exact revision and up to 96 Unicode code
  points of title for each pinned record (at most five). No bodies,
  relationships, provenance, counts of other records, or personal Memory.
  As in Todo lists, a task linked to a plan is visible only when the plan
  is also readable in the same assignment.
  Unpinned records are not prefetched: an assigned ID may be a creation
  target. Rust checks permissions and reads the active revisions and titles
  in one SQLite snapshot; if any pin no longer matches, the first request
  is withheld. Pi does not replay these headings after the first request.
  They do not satisfy the required explicit pinned reads or grant writes.
- **Pyramidal Knowledge recipient:** the same bounded headings and exact
  revision checks apply. No other branch receives those headings or record
  bodies. The root receives an untrusted report with verified read/write
  IDs and revisions. If the report exceeds its delivery budget, its text
  is shortened and marked as truncated; verified receipts are preserved.
  Existing reviewed file snapshots are unaffected.

## Manual technical observations

`/harmony knowledge observe <note-id>` takes a title and multiline body
in local operator UI, before a paged review of the exact destination and
text. No model tool or separate record type is used: it creates a native
Notepad record through the existing private broker. The project, primary
role and session binding are rechecked at review and before dispatch; the
broker enforces the ordinary note policy, quota and create-only behavior.
Cancelled or invalid drafts are not sent; unconfirmed receipts are
reported as uncertain. The note is intentionally available to the
project's authorized readers, not to personal Memory or automatically in
the conversation.

## Archival, retention, and cleanup

The Pi integration provides `/harmony knowledge cleanup`. It previews
due tasks and inactive, unapproved drafts, and applies the exact group
only after operator review. The backend checks `knowledge.cleanup` on
`archive` as well as per-record read/write policy. The archive itself
preserves the stored content, records the archive time and removes the
record from active quota and FTS in the same transaction. Existing
archives without a known timestamp remain undated after migration.
Drafts with any active linked task stay active until the linked-plan
closure workflow can review those tasks. Use `/harmony knowledge archives` to list visible archived IDs and UTC
dates. Pass the returned continuation unchanged, even on an empty page.
After 1,024 scanned rows, this can be an opaque cursor instead of a visible
ID. Restart the list if it goes stale. The listing never publishes bodies
or hidden IDs. Use `/harmony knowledge restore
<kind:id>` (for example, `plan:release`) to review and reactivate exactly
one archived revision. Restore requires `knowledge.cleanup` on
`restore`, read/write access to the record and read access to any linked
plan. The operator's confirmation cannot be reused for a different
revision. The transaction checks capacity, requires a linked task's plan
to be active, and rejects missing or cross-plan prerequisites. A
same-plan archived prerequisite still blocks readiness. Restored content and state are unchanged; a
restored old draft or terminal task can still qualify for a later
cleanup. The primary can request `harmony_plan` with `action: "close"`
for the latest revision of a plan that has an approved baseline, or
`action: "reject"` for a native draft that has never been approved. Reject
will not archive an approved plan with a pending revision; restore returns
a rejected draft to its unapproved state. To replace an approved plan,
request `action: "supersede"` with `id`, `expected`, and
`replacement: { "id": "...", "expected": "..." }`. The replacement must
be a distinct active plan in the same project with an approved baseline
and no pending revision. Pi shows that plan and its approved revision
before confirmation. The approval binds both current plan revisions;
the transaction leaves the replacement and its tasks unchanged. It does
not move the original tasks or create a persistent successor link.
For each archival operation, Pi shows
the number of linked tasks and lists every pending or in-progress task
before asking once. The review binds the plan and every active linked
task revision; a new, changed or removed link invalidates the whole
review. The transaction archives the plan and its active linked tasks
without completing or cancelling anything. It preserves the approved
baseline, any pending draft, and existing archived task dates.
A named policy must allow read and write for all affected records and
permit review via `knowledge.cleanup` on `archive`. Secondary agents
cannot close, reject, or supersede a plan. For supersession the named
policy also needs read access to the replacement, not write access.
`/harmony knowledge cleanup archive:note:id` reviews one active note by
title without reading its body into Pi. The operator confirms its exact
revision before it leaves active lists and search. This releases a note
slot without deleting the note, and the normal restore flow can recover
it. The route requires `knowledge.cleanup` on `archive` plus read and
write access to that note. There is no automatic note archival.

For an explicit retirement, use
`/harmony knowledge cleanup retire:note:old:obsolete` or
`/harmony knowledge cleanup retire:task:old:superseded:new`. Reasons are
`obsolete`, `duplicate`, and `superseded`; the latter two require an
active replacement of the same kind (and plan, for tasks). The source
requires read and write access; the replacement and linked plan require
read access. The review binds the source and replacement revisions
and the archive cap. The atomic update archives only the source. It does not
change dependencies, complete the source, or edit its replacement.
An archived prerequisite stays blocked; connecting its dependent to the
replacement takes an explicit Todo edit. An old session pin cannot see or
reuse the retired record.

A plan uses its existing close, reject or supersede flow, keeping
the reviewed group and approved baseline. Retirement reason and historical
replacement are archive metadata only. Restore shows them in the operator
review (redacting an unreadable replacement), then clears the metadata
while returning the record to active use. Update Pi and its backend
together before using this flow.

`/harmony knowledge cleanup purge-preview` shows up to 16 candidates
in the operator UI, without bodies or any write action. It requires
`knowledge.cleanup` on `purge` and read/write access to each displayed
record. A bounded scan can return a continuation even when every scanned
record is hidden; its position does not reveal an archive ID. It excludes
undated archives, records still within the configured recovery window
(30 days from archival by default), and plans or tasks referenced by any
active or restorable record. `/harmony knowledge cleanup purge` reviews
the same bounded page and requires explicit confirmation before deleting
exactly that page. A
read-only preview returns no mutation credential. Pi opens a private
one-shot pipe to a trusted local child for destructive review; it sends
consent only after the operator chooses the final confirmation. The child
holds the original batch in memory, checks the challenge on that same pipe,
and exits after one decision. It binds the verified project, cursor, live
policy and exact record revisions. This is not a security boundary against
another process with unrestricted access to the same OS account. A changed candidate or reference cancels the batch. A purged
plan's private approved baseline is removed in the same transaction.
SQLite compaction runs only after commit and can be deferred without
retrying deletion. `/harmony knowledge cleanup purge-early:kind:id` is a distinct
operator action for exactly one dated archive still within the configured
recovery window. It also needs `knowledge.cleanup` on `purge_early`.
Pi warns that it skips the recovery window and requires separate
confirmation bound to that exact ID and revision. It does not bypass
the reference guard or allow deleting unknown-date archives. Use `/harmony knowledge cleanup purge-group:plan:id` for an
archived plan with linked tasks. It previews the complete group (up to
500 linked tasks) and requires `knowledge.cleanup` on both `purge`
and `purge_group`. All members must be readable, writable, archived for
at least the configured recovery window, and free of references from
tasks outside the group.
Unknown dates, active tasks, revoked permissions, and oversized groups
block the entire operation. The operator confirms the whole group;
any changed member or reference invalidates the confirmation. This
does not enable early group purges or expand into other plans.

Cleanup is driven by whether work is still useful and by its state, not by
oldest-first eviction. Every record has a durable archive marker and the
time it was archived. Archiving preserves its ID, provenance and revision
history. Archived records do not count against the active quotas and are
excluded from default lists, search, and session context. Explicit archive
inspection and restoration remain available. A restore takes an active slot;
if the quota is full, reject it without removing any other record. Creation
at the active quota fails with a clear error and does not trigger eviction.

The shared archive has a configurable per-project cap (2,000 archived
notes, tasks and plans by default). Undated records count; private
approved baselines do not occupy an extra slot. A batch must fit in full,
including plan lifecycle actions with linked tasks. Capacity is verified
again inside the write transaction, alongside the reviewed settings and
candidate revisions. An archive over the cap is retained intact; restore
or explicitly reviewed purge can free space. Reaching the cap never
triggers an eviction or purge.

| Type | Archive policy |
| --- | --- |
| Todo | Archive completed or cancelled tasks after the configured task grace period (7 days by default) from the terminal transition. Reopening clears the timer. Archive tasks linked to a closed plan together with that plan; surface any unfinished tasks during the close review before changing their state. Archiving or cancelling a prerequisite never marks it complete or silently releases an active dependent task. |
| Plan | Archive closed, superseded, or rejected plans. Archive an inactive draft after the configured draft grace period (30 days by default) without a substantive change; simply reading it does not reset the clock. Never automatically archive an approved plan in progress. Keep the approved revision and the latest revision (one if they coincide). Compact intermediate revisions through the archive/purge flow; preserve evidence still needed by active references. |
| Notepad | No automatic archival. Warn at 160 of 200 active notes (80%); leave decisions and their context intact until the operator chooses to archive them. |

Knowledge owns a single project-wide `cleanup` tool and one retention
policy. Notepad, Todo, and Plan do not expose separate cleanup actions.
Their state-specific rules feed one read-only preview, grouped by type
and action: archive, purge, compact plan revisions, or warning only.
The operator reviews the combined preview and confirms once. Bind the
confirmation to the verified project, the policy, and the exact candidate
revisions. If anything relevant changed, invalidate the whole preview and
show a new one; do not apply only part of the old plan. Apply the approved
database changes in one transaction.

Harmony has no background process. At interactive Pi startup the host
checks the verified project once with the same bounded retention scanner.
Set `HARMONY_KNOWLEDGE_STARTUP_ARCHIVE=1` at launch to opt in; an existing
wildcard permission does not opt in. It applies reversible archival only
if the launch policy allows
`knowledge.cleanup` on both `archive` and `startup_archive` and allows
reading and writing every candidate. Notepad capacity warnings are shown
only if the policy allows `knowledge.read` on `list:note`; they do not
change the archive set. `ask` never permits an automatic
archive; use the manual cleanup command to review it. Reloading,
switching sessions in the same process, and noninteractive runs do not
trigger this pass. It creates no store for a new project, and does not
optimize search, report purge candidates, or purge records.

The default recovery window is 30 days **from archival**, not creation.
The operator can set the three thresholds in [preferences](../../user/reference/preferences.md#knowledge_retention).
Rust loads the operator-owned policy for the preview, binds the relevant
values to the review, and checks them again inside the write transaction.
Permanent purge normally becomes eligible after that window. The single-record operator override above is the only exception. Default to requiring operator confirmation
of the purge preview; opening a project must not perform an unreviewed
hard deletion. Purge deletes archived rows transactionally and attempts
SQLite compaction separately, outside the delete transaction. If the
database is busy, report compaction as deferred without undoing or
repeating the confirmed deletion.

Acceptance: archived rows free capacity and never reappear through a pin;
restoring at a full quota fails intact; an old active note or approved
in-progress plan survives; a terminal task and a closed plan use their
own archival rules; a stale cleanup preview cannot delete a changed or
restored record. A mixed preview spans all three types, writes nothing
before confirmation, and takes one approval to apply. Do not confuse
this policy with session retention.
