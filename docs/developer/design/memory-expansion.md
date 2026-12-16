# Memory expansion: keep the admission boundary closed

Status: privacy regression baseline, opt-in launcher identity probe,
operator-only writes for `test-scope`, and independent opt-in disclosure
for its exact revision in relevant root-primary turns. No free text, new
capture source or migration is enabled.

The current pilot admits only canonical preferences that the operator
stated and reviewed. Keep that property for the first expansion. Do not
make a free-text field writable on the assumption that a model,
classifier, redactor or human review can catch every prohibited detail.

## Recommended first slice: project-scoped typed preferences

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
only inspect, set and forget for the first typed field. Its distinct
`project-memory.sqlite3` namespace and seals bind rows to the verified
project without migrating global Memory or Knowledge. The read-only
global fallback applies only when the verified project has no override.
There is no workspace tool or index for the project database. Scoped
disclosure is a Pi-only system section, not a tool result or journal entry.
Pi checks the exact revision before projection and before provider
dispatch; a cached response or prior successful probe never authorizes
another request. Global tool results omit the displaced field from the
workflow body in scoped turns, and workflow search snippets in those
turns are withheld rather than mixing project and global values.

## Free-form text is a separate decision

Do not add a generic document, summary, project name or tag field to Memory
as part of the scoped-preference work. A closed catalogue is a structural
guarantee; it is not evidence that arbitrary prose is safe to store.
An operator's review checks intent and provenance, but does not replace a
privacy boundary. If free-form documents are considered later, specify
which statements are eligible and how to enforce that policy at admission
and read time. Until there is a demonstrable boundary, reject the entire
free-text payload and do not save redaction candidates.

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
