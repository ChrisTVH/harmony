# Persistent goals: local operator workflow

Goals are private metadata, resumed manually and separate from the Pi
checklist. The Linux implementation is an operator-only slash command,
not a model tool or a scheduler.

## Use in Pi

Load the full package with a matching backend, a named launcher policy,
and an explicit project root (`HARMONY_READ_ROOT`). The project
filesystem must report a creation timestamp for the worktree directory
so a replaced directory cannot be mistaken for the original.

| Command | What it does |
| --- | --- |
| `/harmony goal new` | Enter a non-secret objective and up to eight acceptance criteria; attach the record locally. |
| `/harmony goal list` | List unarchived goal IDs and states for this worktree and profile. |
| `/harmony goal attach ID` | Reattach an open or paused goal in this session. |
| `/harmony goal show [ID]` | Inspect the attached goal, or inspect a specific record including a closed goal. |
| `/harmony goal evidence` | Record a short test or commit reference for a criterion on the attached open goal. |
| `/harmony goal pause`, `resume` | Pause or reopen work on an active goal; pausing marks old evidence as stale. |
| `/harmony goal complete`, `abandon` | Review the exact revision and explicitly confirm closure. |
| `/harmony goal archive ID` | Review and archive a closed goal. It keeps its ID and is still available with `show ID`. |
| `/harmony goal detach` | Forget the attachment in this session without changing the saved record. |

Tab suggests IDs from this worktree and profile. `attach` suggests open or
paused goals; `archive` suggests closed goals. Archived IDs are not
suggested, but `show ID` can still inspect them. The suggestions show only
the ID and state, not the objective or evidence.


An attachment never starts work. New sessions and changes in the session
tree close pending goal dialogs and do not carry over an attachment. Input is entered in local dialogs;
do not paste credentials, shell commands, logs, or transcripts. References are short,
printable labels, not commands, and Harmony does not dereference them or
claim they prove the criterion. To complete a goal, every criterion needs
current evidence and the operator must confirm the exact revision.
Nothing is projected into the model's context in this implementation.

## Separate a goal from the Pi checklist

The [session plan](../reference/plan.md) is useful for tracking the steps in one Pi
branch. It can reload the checklist when Pi reopens that session, but it
does not start work and is not a record shared across sessions. A
persistent goal should answer a different question: what result did the
operator ask for, and what evidence remains valid? Keep branch plans as navigation aids, not as the source
of truth for goals.

| Question | Keep in the branch plan | Keep in a persistent goal |
| --- | --- | --- |
| What is this conversation doing now? | Small checklist and its current step | No conversation state |
| What closes the work? | Completion of checklist steps | Explicit acceptance criteria and dated evidence against a known revision |
| What survives a new Pi session? | Only the plan of the session reopened | The goal record, attached manually within its verified project and profile |
| Who can act? | Normal tool permissions | Normal tool permissions, unchanged by the goal record |

## Storage and revisions

Each physical worktree and named primary profile has a separate private
directory under `~/.pi/harmony/goals/v2/`. A scope binds the canonical
root, device, inode, creation timestamp, and profile. A replacement
worktree does not inherit its predecessor's goals or IDs.

At most 64 **unarchived** records are kept per scope. Archive a completed
or abandoned goal to free a slot. Archived records stay private and
readable by their exact ID; the regular list does not scan the archive.
IDs increase within a scope and are never recycled. Archiving retains the
record on disk, not in a trash or an external service. This first release
does not import or delete any flat records created by the uncommitted
prototype.

A stable, private per-scope lock covers creation, the count limit, ID
allocation, revision checks, and archiving. A new ID is reserved durably
before its record is created; interruptions can leave gaps. The backend
opens directories and files without following symlinks, checks ownership
and access, writes and syncs a private temporary record, then renames it
and syncs its directory before acknowledging success. A busy store or
mismatched revision is reported rather than silently retried. Corrupt
records do not block other scopes. On an uncertain write outcome, inspect
the goal before retrying. Do not reconstruct corrupt records from model
history.

This is local metadata protection, not isolation from processes that
already run as the same OS user. Only trusted operator-facing clients
should use the operator subprocess. Do not grant untrusted tools access
to the home directory.

### Lifecycle and authority

- **Open:** the operator starts a goal with a concrete outcome and
  acceptance criteria. Inspecting a record does not change its revision.
- **Paused:** the operator marks the goal as paused. Past references remain
  visible but are marked stale. A goal does not control other Pi sessions.
- **Completed:** current evidence covers all criteria and the operator
  explicitly confirms closure. Marking all checklist steps as done, or
  a secondary returning a favorable review, is not acceptance.
- **Abandoned:** the operator closes without claiming success. Neither closed state launches work or silently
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
on its own, and grants no execution to secondary agents. Plan revisions, goal
revisions, and permission grants are distinct.

## Verification

1. Create a goal in one real Pi fixture, exit, and attach it from a
   different session with the same verified worktree and named profile.
   Its evidence and criteria survive, but no model call or tool effect
   occurs before a new operator action.
2. Reject an incompatible worktree, replaced root, profile change,
   corrupted record, or stale revision. A concurrent update must not
   overwrite the latest record, including when another session opens the
   new record inode after replacement. Save-stage interruption tests
   check intact records before rename, before directory sync and after it. They do not simulate power loss.
3. Reopening or switching a Pi branch must not create a goal or implicitly
   authorize work. Changing the revision invalidates old evidence where
   appropriate. The Pi fixture verifies that no record reaches a simulated provider,
   including after switching to a different model with the same named
   profile. A completed or abandoned
   goal does not resume by itself.
4. Show a clear blocker when evidence is missing. Close only against
   current evidence and explicit operator confirmation; record closure
   separately from the session plan.

The separate [automation design](../../developer/design/automation-evaluation.md) does not
depend on enabling this store to run tools. No scheduler is part of
the first delivery.
