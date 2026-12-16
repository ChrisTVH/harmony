# Project Knowledge: OpenChamber reference and Harmony rules

This is the source map and design for Knowledge. The opt-in Pi pilot
supports native records, reviewed archival, plan closure and explicit
operator-confirmed purge. OpenChamber
was inspected at commit `85e99ca05249`. Paths in the source map are relative
to that repository.

## What OpenChamber does

| Area | Observed rules | Source |
| --- | --- | --- |
| Ownership | Notes, todos, and plans belong to the project, not a session. Local records sit in a server-owned, identity-scoped `context.json` and `plans/`; checkouts of the same repository/subpath may share that identity. Notes/todos can opt into a repository JSON file and plans can be shared as Markdown. Agent memory is a separate store. | `packages/web/server/lib/project-context/DOCUMENTATION.md:8–29,87–132,217–243`; `packages/web/server/lib/project-identity/DOCUMENTATION.md:28–59` |
| Notes | Short user-facing records with stable IDs and origin: manual, selection, or agent. A note may refer to a plan; chat-derived notes can point to their original message. An agent-created note is attributed to its calling session. | `packages/web/server/lib/project-context/contracts.ts:33–56`; `packages/web/server/lib/openchamber-control/project-knowledge.ts:139–157` |
| Todos | Backlog or unfinished work, not the active turn's internal checklist. A dependency must join todos in the same plan; new missing targets, self-links, and cycles fail. Ready means unfinished with all remaining dependencies complete. Deleting a todo removes incoming links; deleting a plan unlinks its notes and todos rather than deleting them. | `packages/web/server/lib/agent-tool/knowledge-guidance.ts:1–5`; `packages/web/server/lib/openchamber-control/project-knowledge.ts:69–72`; `packages/web/server/lib/project-context/runtime.ts:61–91`; `packages/web/server/lib/project-context/DOCUMENTATION.md:176–208` |
| Plans | Markdown starts with a title. Progress comes only from the `## Steps` checklist, not a second stored status. The agent saves and presents plans for review, and ticks steps as it implements them. Plan-to-session links are separate; listing returns summaries instead of plan bodies. | `packages/web/server/lib/openchamber-control/project-knowledge.ts:182–213`; `packages/web/server/lib/project-context/plan-progress.ts:19–36`; `packages/web/server/lib/project-context/DOCUMENTATION.md:153–174` |
| Tool and writes | `openchamber_knowledge` has list, save, delete, and show. Calls resolve a project owner and check the setting. Lists can filter by kind, plan, or readiness; the agent is guided to list before creating. Notes/plans support conditional replacement with the previous text, but that token is optional. Todos patch named fields. The runtime serializes writes per store; neither agents nor callers choose storage filenames. | `packages/web/server/lib/openchamber-control/project-knowledge.ts:74–102,116–136,149–179,244–265`; `packages/web/server/lib/project-context/runtime.ts:161–205` |
| Session context | Pins are explicit per-session attachments. Before sending, the server writes pinned context to session instructions separately from the user message; it survives compaction and revert. Optional failures do not block the send. | `packages/web/server/lib/session-knowledge/DOCUMENTATION.md:15–27,37–78,95–113` |

## Contract for Harmony

- **Storage:** one local SQLite database, proposed as `<verified-project>/.harmony/knowledge.sqlite3`. Keep the global Memory database separate. Resolve the project from the trusted launcher/session, not from a model-supplied path or Git remote. Sharing across checkouts or machines is not implicit.
- **Git:** provision `.harmony/.gitignore` before opening a new database, using the explicit rule `/*` relative to that directory. It covers the database, any journals and sidecars, and the ignore file itself. Do not edit the project's root `.gitignore` or untrack pre-existing files automatically. Check for an already-tracked database; ignore rules cannot protect a file Git already tracks. Any shareable export is a separate, explicitly approved artifact, not the database. The workspace path policy also reserves `.harmony` from regular Read, Discovery and Patch access.
- **Records:** use stable IDs and explicit origin. Start from notes, todos, and plans; the evidence record in Harmony's draft is a Harmony extension, not an OpenChamber type. Use project ownership and the independent Knowledge feature switch on all operations.
- **Write rules:** validate new links and the dependency graph inside a transaction. Update named fields only. Require a revision token for replacements and deletes; fail on a stale revision rather than silently overwriting it. Apply unlinking and dependency cleanup atomically.
- **Read rules:** list bounded summaries before loading bodies. Attach only explicitly selected or pinned records to a session. Treat bodies as project data, not as system instructions. Keep personal preferences in Memory, durable shared rules in repository docs, and unfinished work in Knowledge.
- **Not copied:** account sync, remote-based store coalescing, automatic moves into Git, and legacy-format migrations. The Knowledge draft now opens the verified project's local database, not the global Memory database.

The ignore rule was checked in a disposable Git repository: the database,
WAL, SHM, rollback journal, and nested files stayed ignored while an ordinary
project file remained visible.

## Native authoring and execution flow

The local `opencode-kit-next` reference is the checked-out content of
`src/assets/skills/writing-plans/`, `executing-plans/`, and
`subagent-driven-development/references/`. It provides workflow rules
and Markdown templates, not a native Knowledge implementation to port.
Use its separation between the approved plan, progress, and evidence:

| Tool | Native responsibility | v1 reference limits |
| --- | --- | --- |
| `crates/tools/notepad` | Project notes: decisions, rationale, short references, and handoff observations. Preserve operator/agent provenance; never infer personal preferences or auto-pin. | 3,000 UTF-16 units per note; 200 notes per project. |
| `crates/tools/todo` | Persistent project backlog plus explicitly plan-linked execution tasks, with stable IDs and optional same-plan dependencies. Show ready/pending/completed state; the turn's private checklist is not silently promoted to the backlog. | 1,000 UTF-16 units per item; 500 items per project. |
| `crates/tools/plan` | Project plan drafts, approved baselines, and explicit revisions. A plan describes outcome, constraints, stable task IDs and acceptance checks. Execution and review do not silently rewrite the approved plan. | 160 UTF-16 units for the title, 200,000 for the complete Markdown body, and at most 800,000 UTF-8 bytes for that body; 500 plans per project. |

The counts and size ceilings follow the observed OpenChamber pilot limits
for local records. Harmony rejects overflow rather than silently
truncating. Limits for model-visible excerpts or transport are separate
from the storage ceiling. Count UTF-16 units explicitly to match the
reference's JavaScript string lengths, and enforce byte limits before
serialization or database writes.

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
binding in K3.

### Boundaries and work order

1. **K1 · Local repository.** `crates/storage/src/knowledge` owns the project
   database, schema and file checks. The trusted tool supplies the verified
   project and record policies. `crates/storage/src/memory` owns the global
   operator database, and `preferences` owns TOML. The two databases share
   only SQLite plumbing in `engine`; Memory retains its 8 KiB record ceiling.
   Do not increase that global limit or introduce a v2 file or a migration
   from the unreleased draft. Checks: isolation between projects, ignored
   sidecars, refusal of foreign records, and exact-boundary plan saves. Rust tests cover those checks and concurrent revision conflicts. This storage slice exposes no Pi tools.
2. **K2 · Domain tools.** Notepad, Todo, and Plan are separate Rust crates
   calling Knowledge with typed commands. They never pick their own
   database or accept a storage path from the model. The adapter lists
   bounded summaries by default, opens bodies on demand, and uses checked
   writes. Acceptance: reject stale writes, invalid dependencies and
   oversized records; deleting a plan unlinks related items in one
   transaction rather than deleting their content.
   **Notepad slice:** `crates/tools/notepad` lists up to 32 active note
   summaries, opens a body by stable ID, and creates or edits within the
   same project SQLite store. The trusted host supplies the actor and
   verifier, never the note request. A secondary edits only its own notes;
   a primary or operator still needs the applicable authority. An update
   preserves origin and checks authority, revision and quota as appropriate
   in the write transaction. Draft-era notes without origin remain readable
   but cannot be edited through Notepad; the draft dispatcher cannot replace
   or delete native notes. The storage quota is 200 active notes with a
   warning at 160. No delete, automatic archive, export, or Pi tool is exposed
   by this slice.

   **Todo slice:** `crates/tools/todo` owns the persistent backlog. It
   keeps stable IDs, immutable origin, up to 500 active tasks, and optional
   links to an active plan. Dependency edges must stay inside the linked
   plan; missing targets and cycles are rejected under the writer lock.
   Readiness is derived from current active, completed prerequisites.
   Cancellation or archive of a prerequisite leaves the dependent blocked.
   The timestamp for entering a terminal state is retained on ordinary edits
   and cleared on reopening. Draft-era tasks remain readable but are not
   promoted to native tasks. Cleanup and the Pi adapter stay outside the Todo crate.

   **Plan slice:** `crates/tools/plan` creates drafts, opens the latest
   draft or the exact approved baseline, and lists up to 32 summaries
   without loading Markdown into the caller. The host checks the project
   and authority; only a normal-mode primary can approve, bound to the
   reviewed revision. The author can propose a revision without changing
   the approved text. Approval publishes the reviewed text and updates
   the head in one transaction. Revisions and approvals reject stale
   tokens; drafts without verified origin remain read-only. An identical
   edit does not change the revision or reset the draft's activity clock.
   Progress is computed from active, linked Todo states and returned only
   if the host authorizes the contributing tasks.

   The latest plan and the approved baseline occupy separate internal
   rows so both can reach the per-plan size limit. Only the active head
   counts against the 500-plan quota or enters ordinary lists and FTS.
   Archiving a head hides both versions from native reads. The lifecycle
   slice must treat the baseline as part of its plan when purging;
   Plan closure is reviewed; rejection and supersession are not exposed yet.
3. **K3 · Native Pi integration.** Keep the branch-journal Plan as the
   default until the project path passes integration, including delegated
   access. No migration of old session plans.
   - **K3.1 · Interactive primary pilot.** Launch a matching local backend
     with `HARMONY_PROJECT_KNOWLEDGE=1 pi`. Its model tools are
     `harmony_notepad`, `harmony_todo`, `harmony_plan`, and
     `harmony_knowledge_search`. The pilot uses the existing named policy,
     the launch project's directory identity, and the Knowledge preferences
     switch. The project Plan replaces the branch tool only in this pilot.
     Turn off the environment flag to use the unmodified branch tool.
   - **K3.2 · Delegated sharing.** In the same opt-in pilot, a primary can
     attach exact records to an unsaved analysis assignment using
     `harmony_delegate start` with
     `knowledge: { read: ["plan:release", "task:verify"], write: ["task:verify"] }`.
     The operator reviews the project, worker destination and record scopes
     before dispatch. Read takes up to eight exact `note:`, `task:` or `plan:`
     resources. Write is optional and must be a subset of read. The primary
     can use search to find the records; workers cannot browse outside the
     assignment. Task links and prerequisites used by the worker must also
     be in scope.
     The worker receives a read tool with paged body text and, if requested
     and allowed, a write tool for creating or editing its own records.
     To edit, it must open the latest revision in the assignment; SQLite
     still checks ownership and the expected revision atomically. Small
     title, task state, exact unique text replacements and appends can
     use `changes` without replacing the existing body. Full replacement
     requires reading a complete short record. Live revisions are checked
     before dispatching protected content or delivering a worker report.
     On interruption, the operator sees any confirmed write receipts and
     which dispatched writes have an unknown outcome. A named
     secondary profile and agent denials can narrow the primary ceiling.
     Neither saved grants nor plan approvals cross this boundary. The worker
     cannot use personal Memory or Secret. The job does not save a worker
     conversation, but its project edits persist. If an edit's outcome is
     unknown, read the record before retrying. The session Plan remains the
     default until the project pilot is enabled.

The pilot's private backend does not take project paths or actor roles
from model parameters. Custom launcher profiles must explicitly permit
`knowledge.read` and `knowledge.write`; `knowledge.approve` permits
presenting a review, not bypassing it. Record resources have the form
`note:<id>`, `task:<id>`, or `plan:<id>`; list resources are
`list:note`, `list:task`, and `list:plan`; the search gate is
`search`. Exclude unreadable records before applying pagination and the FTS
result cap; stop on project verification failure instead of treating it as
an empty set. Use one direct Knowledge call per model turn step.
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

Add acceptance cases to K2/K3: an old but still valid entry remains active;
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
| Interactive primary, including the root in the pyramidal pilot | Project policy | Project policy and expected revision; may edit another owner's records without changing provenance | Exact revision and operator review | Separate policy and existing operator review |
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

**Bounded pilot:** with project Knowledge and the orchestration pilot both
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

- **Interactive primary (including the root of the pilot):** start with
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

The opt-in Pi pilot provides `/harmony knowledge cleanup`. It previews
due tasks and inactive, unapproved drafts, and applies the exact group
only after operator review. The backend checks `knowledge.cleanup` on
`archive` as well as per-record read/write policy. The archive itself
preserves the stored content, records the archive time and removes the
record from active quota and FTS in the same transaction. Existing
archives without a known timestamp remain undated after migration.
Drafts with any active linked task stay active until the linked-plan
closure workflow can review those tasks. Use `/harmony knowledge archives` to list visible archived IDs and UTC
dates, or add the last visible ID as a continuation. The bounded listing
never publishes bodies or hidden IDs. Use `/harmony knowledge restore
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

Harmony has no background process. At interactive Pi startup the pilot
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
