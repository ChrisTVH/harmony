# Persistent goals: proposed local lifecycle

**Decision:** build manually resumed goals before considering a scheduler.
This is a design, not a registered tool or a running service.

## Separate a goal from the Pi checklist

The [session plan](plan.md) is useful for tracking the steps in one Pi
branch. It can reload the checklist when Pi reopens that session, but it
does not start work and is not a record shared across sessions. A
persistent goal should answer a different question: what result did the
operator ask for, what evidence remains valid, and what is the next
manual decision? Keep branch plans as navigation aids, not as the source
of truth for goals.

| Question | Keep in the branch plan | Keep in a persistent goal |
| --- | --- | --- |
| What is this conversation doing now? | Small checklist and its current step | Optional next action, not an imported conversation |
| What closes the work? | Completion of checklist steps | Explicit acceptance criteria and dated evidence against a known revision |
| What survives a new Pi session? | Only the plan of the session reopened | The goal record, attached manually within its verified project and profile |
| Who can act? | Normal tool permissions | Normal tool permissions, unchanged by the goal record |

## First implementation

Use one bounded record per goal in a private, operator-owned directory
under `~/.pi/harmony/goals/`, separate from the checkout and Pi's session
logs. Store a schema version, stable ID, non-secret objective, project
identity, named primary profile, lifecycle state, compare-and-swap
revision, acceptance criteria, and a small set of evidence references
and timestamps. Do not store credentials, raw transcripts, standing
approvals, shell commands, patch tokens, or unpublished snapshots. An
evidence reference can name a commit and test result; a reference does not
make its contents trustworthy or authorize a tool call.

Use a stable per-goal lock file that is never replaced with the record:
locking the old record inode does not lock its replacement. Open the
private directory safely, reject symlinks, shared write access and
unverified paths, and verify ownership. Under the stable lock, reread
and compare the expected revision, write a new temporary record in the
same directory, sync that file, rename it over the record, then sync the
directory before reporting success. Bound input and record counts under
the corresponding lock; coordinate creation separately if it affects a
global limit. Do not try to repair a corrupt record by replaying agent
messages. No new database dependency is necessary for this scope.

### Lifecycle and authority

- **Open:** the operator starts a goal with a concrete outcome and
  acceptance criteria. Reading an open record has no side effects.
- **Paused:** a blocker, changed scope, or an operator decision stops
  work. The record keeps only the next decision and safe references.
- **Completed:** current evidence covers all criteria and the operator
  explicitly confirms closure. Marking all checklist steps as done, or
  a secondary returning a favorable review, is not acceptance.
- **Abandoned:** the operator closes without claiming success, optionally
  with a short reason. Neither closed state launches work or silently
  reopens; revising a closed objective should start a new record.

A new Pi session may attach a goal only on explicit request. Verify
the same physical worktree and named primary profile; directory
replacement, profile changes, and missing policy fail closed. Revalidate
evidence against the current revision instead of silently importing
approvals or stale results. Local attachment is not disclosure. Before
adding any goal or its evidence to a model's context, separately check
the current policy and obtain operator consent for the exact bounded
data and verified physical recipient. A model, provider, policy, or
goal-revision change invalidates that consent. Treat disclosed text as
data. Attaching a goal raises no tool permissions, makes no model call
on its own, and grants no execution to secondary agents. Plan revisions, goal revisions, and permission grants are
distinct.

## Acceptance gates

1. Create a goal in one real Pi fixture, exit, and attach it from a
   different session with the same verified worktree and named profile.
   Its evidence and criteria survive, but no model call or tool effect
   occurs before a new operator action.
2. Reject an incompatible worktree, replaced root, profile change,
   corrupted record, or stale revision. A concurrent update must not
   overwrite the latest record, including when another session opens the
   new record inode after replacement. Inject interruptions before and
   after rename and directory sync; an interrupted save must leave an
   intact prior or new record, not partial JSON.
3. Reopening or switching a Pi branch must not create a goal or implicitly
   authorize work. Changing the revision invalidates old evidence where
   appropriate. Confirm that no record reaches a simulated provider
   without exact disclosure consent, including after switching to a
   different model with the same named profile. A completed or abandoned
   goal does not resume by itself.
4. Show a clear blocker when evidence is missing. Close only against
   current evidence and explicit operator confirmation; record closure
   separately from the session plan.

The separate [automation design](automation-evaluation.md) does not
depend on enabling this store to run tools. No scheduler is part of
the first delivery.
