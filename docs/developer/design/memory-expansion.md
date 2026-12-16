# Memory expansion: keep the admission boundary closed

Status: the bounded pilot is implemented and verified with disposable
projects and providers. The opt-in launcher binds the project; the
operator can review writes for `test-scope`, `review-order` and
`reference-order`, opt in to each exact revision for relevant
root-primary turns, or inspect a local derived summary. Existing project
preferences upgrade in place on the first writable open. No free-form
content, new capture source or import is enabled. Free-form admission is
future work, not a condition of completing this pilot.

The current pilot admits only canonical preferences that the operator
stated and reviewed. Keep that property for the first expansion. Do not
make a free-text field writable on the assumption that a model,
classifier, redactor or human review can catch every prohibited detail.

## Implemented scope: project-scoped typed preferences

Allow the operator to use a supported preference, such as test scope or
review order, for one registered project without changing the global
default. This solves a concrete problem: a preference for targeted tests
in one project need not become the default everywhere. A technical
decision or shared project note still belongs in project Knowledge, not
personal Memory.

- **Admission:** keep the same closed key and value catalogue at the Rust
  broker. The first scoped write is an operator-only Pi command, with an
  exact review of project, preference and value. No model writes, chat
  capture, transcript import, document bodies or model-generated summaries.
- **Identity:** derive the project binding from the trusted launcher's
  verified project identity, not a model path, the active directory name,
  a Git remote, or a label from a project file. Store the mapping outside
  the repo, in the operator's private state. An ambiguous, moved, or
  unverifiable project receives no scoped data until the operator binds it
  again. Specify and test the binding before changing storage.
- **Read and precedence:** a verified scoped value overrides the same
  global preference only for that project. Absence can fall back to the
  global value; corruption or loss of project verification cannot broaden
  the query. The operator can inspect either scope directly. The model
  receives the minimum resolved values only with the existing root-primary
  recipient consent and relevance checks. On a project change, stop any
  prepared delivery and require fresh consent. Do not disclose project
  paths or other-project titles to the model.
- **Lifetime:** bind the exact scope to review, expected revision, commit,
  index update and delivery. A change to the project or recipient during a
  review invalidates it. Keep revision conflict handling atomic. Clear the
  scoped value with a reviewed forget action; make the return to the global
  default explicit. Index only verified current records for the selected
  scope in RAM. Do not reuse Knowledge tables, FTS indexes or tool grants.

This slice should ship behind an explicit opt-in, after integration tests
demonstrate the scope rules. Global Memory remains unchanged when the
feature is off. There is no automatic migration from conversation history,
Knowledge, Scratch, model output or tool results.

## Launcher identity probe

On Linux, `HARMONY_MEMORY_PROJECT_PROBE=1` makes the Harmony launcher
discard any incoming binding and obtain a new one from the selected
absolute backend. Off by default; native and MCP-only launches do not bind.
A private backend command rechecks the current scope against the launch
binding and returns only an opaque project ID. It accepts no path or ID as
an argument and is absent from the normal JSONL tool registry. Neither
command opens Memory or initializes preferences.

Identity uses the canonical launcher root, its opened directory's device
and inode, and its creation time. Opening from a child directory within
the same scope preserves the ID. A different checkout (even with the same
name and relative directories), an explicitly aliased root, a replaced
root, or an unverified scope is rejected against the original binding.
A filesystem without a verified directory creation time cannot bind.
The probe does not authenticate callers running arbitrary local code as
the operator, authorize Memory disclosure, or persist operator enrollment.

The private preferences command rechecks that identity at admission and
inside each write transaction, including before it commits. A change to
`features.memory` is rechecked at the same boundary. It accepts
only inspect, set and forget for those three typed fields and verifies pending
disclosures together in one read snapshot. Its distinct
`project-memory.sqlite3` namespace and seals bind rows to the verified
project. A writable open transactionally widens the pilot database
constraint for the workflow catalogue, preserving existing revisions and seals.
Secure deletion is enabled before retiring the old table.
Read-only inspection does not migrate; global Memory and Knowledge do not change. The read-only
global fallback applies only when the verified project has no override.
There is no workspace tool or index for the project database. Scoped
disclosure is a Pi-only system section, not a tool result or journal entry.
Pi checks the exact revision before projection and before provider
dispatch; a cached response or prior successful probe never authorizes
another request. Global tool results omit the displaced field from the
workflow body in scoped turns, and workflow search snippets in those
turns are withheld rather than mixing project and global values.

## Derived project summary

`/harmony memory project-summary` is an operator-only view of the current
project's verified overrides. The private broker reads the closed catalogue
in one read-only snapshot; it does not initialize storage, fall back to
global preferences, or return a project identity or revision token.
Invalid scope, disabled Memory or invalid data produces no summary.
Pi builds the display using a fixed template and validated fields; it never
stages this command as a provider payload, indexes it or writes it to the Pi
journal. The summary has no editable metadata or body. No model participates
in production of this view.

## Free-form text is a separate decision

Do not add a generic document, summary, project name or tag field to
Memory. Two documents can have the same format and size but represent
different privacy cases: a workflow preference versus a prohibited
personal detail. Local storage, encryption and explicit review protect
access or confirm intent; none decides whether those bytes are eligible
to be saved. A model, denylist or redactor can help suggest a structured
entry, but cannot be the admission control for arbitrary prose.

| Operator goal | Destination | What is admitted |
| --- | --- | --- |
| Remember a personal default or a preference for one project | Memory | A statement expressly made by the operator, with a fixed key and a closed value set. No free-text title, body, labels or source excerpt. |
| See a document or summary of saved preferences | Derived Memory view | Render verified records through a fixed template in the requested scope. No additional stored copy, history entry, or provider access from viewing it. |
| Record an architecture decision, technical investigation, or work handoff | Project Knowledge | A project artifact, subject to Knowledge's own rules and access. An operator can use `/harmony knowledge observe <note-id>`. Never copy it into personal Memory or move it automatically. |
| Keep arbitrary personal prose, or import a conversation or model-written summary into Memory | Not admitted | Reject the entire input before any write; do not retain redaction candidates or the offending payload as diagnostics. |

**Acceptance criteria for a new document type.** First specify what new
information the operator needs to recall. If it can be represented as
typed statements, define the closed fields, exact allowable values, input
source, and scope. Unknown types, values, and fields reject the entire
request. Rust must verify admissibility and provenance on both write and
read. Edit and forget apply to the source records, so views cannot keep
stale copies. Relevance and recipient consent remain independent of
admission. A model may not mint new durable facts or widen scope.

There is no approved admission mechanism for arbitrary prose under the
current privacy contract. Keep that capability deferred rather than
assuming manual review, a separate local database, or an opt-in setting
makes prohibited information eligible. Reopen the decision only against
a concrete use case and with a demonstrable admission boundary. Do not
treat a fixed summary view as completion of the free-text feature.

The local draft UI is an input surface, not persistent storage. It may
extract supported statements into a review, but must discard the raw draft
before review and must not send it to the provider, broker or Pi journal.
An ordinary user message is different: its text can be sent and journaled
as part of that conversation even when Memory does not save it. Turning
Memory off does not delete or recall messages already sent or stored by Pi
or a provider.

## Release gates

Use synthetic HOME directories, projects, sessions and loopback providers.
Check actual state and outgoing requests, not only a success message.

| Test | Required result |
| --- | --- |
| Unsupported inputs | Free text, scope injected into an existing request, extra metadata, quoted material and tool/model data are rejected. A mixed invalid broker batch mutates neither rows nor indexes. Rejection does not repeat the input. |
| Two projects and global fallback | Identical fields and display names in two projects remain independent. The wrong project cannot open, list, search, forget, compact or receive the other's entries. Verify the global fallback only for a missing field in a verified binding. |
| Review races and no inheritance | Change project, model, branch or revision during stable review and before provider dispatch. No late commit or disclosure. Secondary/Code Mode never acquire Memory. |
| Storage and history | Inspect broker output, SQLite and sidecars, the Pi journal, and requests before and after compact, reload, reopen and forget. No raw draft, summary source or rejected text appears. Check ordinary user history separately; its retention is not a Memory guarantee. |
| Failure | Disable Memory, substitute the project binding, and damage a scoped row with a synthetic marker. Fail closed without opening another scope or journaling the marker. |

The current pilot regression covers the admission and history distinction.
The launcher, storage and Pi fixtures verify identity separation, local
review, rollback on revocation, separate scoped consent, relevance and
revocation before provider dispatch. There is still no project index or
capture from the model. New scopes require their own acceptance tests. See [local Memory](../../user/guides/memory.md)
and [Memory statement integrity](architecture.md#memory-statement-integrity).
