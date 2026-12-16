# Primary orchestration design

**Status:** mode and branch policy designed (10a–10b). The 10c pilot is wired to Pi and Rust behind an explicit test gate.
Normal mode is unchanged, and the pilot remains off by default.

## Modes

| Mode | Enabled by | Root primary | Child primary | Secondary |
| --- | --- | --- | --- | --- |
| Normal (default) | Current Pi launch | Uses its own tools and may delegate to its configured secondaries | Not available | Works only on its assigned job |
| Orchestrator (opt-in) | Operator selects a trusted launcher profile for a new root session | May request a named child primary and keep working after the operator approves that assignment | Runs in an independent session and may coordinate its own eligible secondaries | Remains a leaf; cannot open or control another session |

A primary definition describes a role; it does not choose the launch mode.
A model reply, project file, saved goal, or secondary report cannot enable
orchestrator mode. In normal mode, the host does not register child-primary
operations and the broker rejects attempts to invoke them. A child runs
with a normal-mode tool surface, not with a copy of the root's orchestrator
authority. Switching modes requires a new root session; reopening does not
upgrade a session or restart a job.

## Target decision ownership

The root primary is accountable for the plan, delegated assignments,
evaluation, retries and final integration. It should not ask the operator
to make routine decisions for each child or secondary. The target is one
operator approval for a bounded branch or batch with known recipients and
inputs, then root-led decisions within that grant. Scope expansion, a new
recipient, or a mandatory review still goes to the operator. The broker
enforces the authorized scope and all live policies; the root cannot grant
authority it does not have or pass standing approvals, credentials or
private history to children. [Memory](../../user/guides/memory.md) is only
available to the user-facing root primary; child primaries and secondaries
receive neither its tool, index, nor statements through delegation.

The pilot keeps separate review gates for assignment,
secondary dispatch and report release. The general permissive preference
does not bypass them. Normal mode remains unchanged.

## First delivery

Use one level of primary children. If the root is depth zero, a child
primary is depth one and its secondary is depth two. The root may also
have its own secondary at depth one. An explicit operator approval covers
one child assignment, not every future request to that child.

```text
Root primary (continues after dispatch)
├── Root's own secondary, if authorized
├── Child primary A (independent session)
│   └── A's own secondary, if authorized
└── Child primary B (independent session)
    └── B's own secondary, if authorized
```

Proposed hard ceilings for the first verification build:

- At most two live child primaries per root. Each primary may have one live
  secondary, as today. A child waiting for the operator still occupies its
  slot. Reject an excess request visibly; do not create a hidden backlog.
- A child receives one assignment and may issue at most two secondary jobs
  for it, sequentially. Limit the child subtree to 16 model calls in total,
  counting calls made by its secondaries, and each secondary to its
  existing six-call ceiling. A trusted profile may lower these ceilings.
  These limits do not change ordinary normal-mode delegation.
- Dispatch spends the budget before sending the request; cancellation and
  an ambiguous response do not refund it. Closing a child does not refresh
  the root's budget: cap admissions at four child assignments per root
  session in the first in-memory prototype. Reopening that session
  does not reset admission: orchestration requires a fresh root until
  the budget ledger can be recovered safely. Reserve one subtree call
  for the child's final report before allocating calls to a secondary.
  Each worker reserves its own final call for a report without tools.
  Never dispatch an extra call after reaching the applicable ceiling.

The numbers are initial design choices, not observed performance. Test
slot and budget enforcement independently of the models. Operator dialogs
do not expire by a model-call count, and their time spent waiting does not
consume model calls. Bound each provider request separately. The first
child pilot exposes only read-only brokered operations and inert proposed
changes. It does not enable live writes, arbitrary commands, network tools,
or nested primary delegation. A later write mode needs a distinct approved
contract and verified confinement; a non-overlap list is not confinement.

## Host boundary

1. The root asks the Pi broker for a child using a configured profile ID,
   a bounded task and the named inputs it wants to share. The operator
   sees the child, recipient and exact shared material before dispatch.
2. The trusted broker allocates a child session ID and returns a handoff
   receipt once admitted. It runs the child independently of the root
   turn. The root can continue; the operator can inspect state and cancel.
   Completion delivers a bounded report through the broker, not by
   merging histories or injecting a new user turn.
3. Give the child a fresh transcript, dedicated provider binding with no
   ambient credential lookup, and an explicit tool projection. Give it no
   startup files or extensions from the parent project. If using Pi's
   SDK, supply the resource loader, settings, model/auth runtime, explicit
   model and session manager rather than relying on defaults. Validate the
   effective tool set, including the absence of MCP, before dispatch.
   An independent Pi session is not by itself a filesystem sandbox.
4. Only the broker owns cancellation, budgets and lifecycle state. Child
   output is evidence, not an instruction to spawn or perform an effect.
   An operator cancellation stops new calls and withholds late results,
   but cannot retract data already sent to the approved recipient.

The existing [secondary adapter](../../user/guides/secondary.md) is a reference for the
leaf boundary, not a shortcut to turning secondaries into primaries. Keep
host lifecycle and operator approval in Pi; keep resource-policy decisions
at the backend boundary as described in [Architecture](architecture.md).
The first prototype can use independent in-memory sessions. Durable
secondary reuse and the common session layout are separate work; no
existing transcript is moved for this design.

## Branch policy and disclosure contract

The root's authority is a ceiling, not an approval. Evaluate each operation
and each resource against the live ancestor policies, the assigned child's
trusted profile, and the immutable scope of the approved assignment. A
secondary on that branch adds its own trusted profile and deny rules; it
cannot widen any of those three inputs. Evaluate the root's ordinary
secondary jobs as before.

| Input | Rule |
| --- | --- |
| Pilot tool projection | Only brokered reads and inert proposals. No live writes, shell, network, MCP, external-directory access, or child-primary dispatch from a child. |
| Assignment scope | Exact action/resource pairs with canonical project-relative paths where applicable. A directory is not a grant to its descendants. Unknown actions, unlisted resources, or missing bindings deny. |
| Ancestor and child policies | Rust evaluates each policy independently without standing approvals. Do not concatenate rule lists: a child rule cannot override an ancestor's denial. |
| Result | For every resource and policy, `deny` wins over `ask`, which wins over `allow`. A fresh decision for that exact operation can resolve `ask` only where the pilot supports an operator review. No review channel means deny. Mandatory review still applies to disclosures even if rules say `allow`. |

Pi owns the in-memory scope and approval records; model arguments do not
supply profile authority, ownership, or approval IDs. Use the backend's
verified project root and working-directory identities in addition to the
Pi branch identity. A Git branch name alone identifies neither the Pi
branch nor the filesystem. Rust remains responsible for resolving and
checking actual workspace resources; the Pi check is not confinement.

### Seal the assignment before dispatch

- Bind the approval to the root session and Pi branch, the logical
  project and verified workspace identity, the specific child, its
  trusted profile and definition revision, and the exact provider/model
  destination. Bind the current authority revisions and a reserved
  assignment ID. Consume the approval for that assignment only.
- Show the operator the exact task, bounded selected input text, and
  destination; bind the approved input bytes and resource identities.
  Send those bytes, not a fresh read by filename. If the evidence or
  binding changes before dispatch, invalidate approval and show a new
  preview. On dispatch, start a fresh transcript with only the approved
  task and inputs plus the child's own trusted instructions. Do not copy
  parent history, tools, settings, credentials, or saved approvals. Use
  only the separately configured provider binding for the child.
- A later file read is not a license to send new bytes to a model. The
  first pilot may release bytes already sealed for that destination.
  Additional text or a different recipient needs a separate exact
  disclosure approval and must still fit the branch scope. Apply the
  same rule to evidence passed from a child to its secondary; an
  approval for the child provider does not authorize the secondary
  provider, even when their model IDs match.

### Revalidate before use and delivery

The broker rechecks ownership, branch activity, policy revisions, resource
identity, and recipient before dispatch, before each operation, and before
releasing a result. The backend reauthorizes against the live workspace at
use; an old check or a reopened session is not a reusable authorization.
Mismatch, cancellation, missing state, or an invalid response fails closed.
A changed rule or definition requires a new grant; it cannot expand a
running assignment. Revalidate scope independently for owners and
descendants; a denied or cancelled ancestor invalidates the subtree.

Return one bounded report to the exact originating root branch and
recipient, not raw tool output, transcript, receipts, or credentials. If
that destination changes or loses authority, withhold the report rather
than rerouting it. The report is data and cannot visit a URL, authorize a
write, or start another job. Cancellation cannot retract bytes already
sent to the previously approved recipient.

### Verification gates for the broker

| Case | Required result |
| --- | --- |
| Ancestor denies and child allows; requested scope is broader than assignment | Deny before any resource use or provider request. |
| One resource denies or asks in an otherwise allowed batch | Denial wins; an ask never authorizes the batch silently. Saved approvals do not count. |
| Profile, Pi branch, workspace identity, input bytes, or model destination changes after approval | Stale approval is not consumed for a new send; nothing is redirected. |
| Child tries to share approved bytes with its secondary without a new disclosure approval | No secondary request. |
| Cancellation or revocation while the child or a descendant is running | No further operations or late report; no automatic replay on reopen. |
| Valid assignment with two independent child branches | Distinct authority and transcripts; one bounded report per assignment to the originating root branch. |

## Piloted execution

The Pi adapter is off by default. Its test gate requires a new root session,
an interactive operator, a named policy, a verified project, an explicit
Harmony binary and one launcher-configured child primary. The child route is
IPv4 loopback only in this pilot, with no inherited credentials. Pi reviews
the task, endpoint, child instructions and exact text before dispatch. Rust
resolves and authorizes snapshots; the adapter verifies the current bytes
and file identity again before dispatch and before report delivery. A
replacement with the same bytes is not the same approved file.

The root can open an assignment and continue after approval; it can list,
follow, or stop assignments. The operator can stop one with
`/harmony primary stop <job-id>`. Switching the session, Pi branch or model
closes the coordinator. Only a bounded, transient report reaches the
originating root, once. No assignment resumes automatically after reopening.
Without a configured secondary the child is tool-free. A trusted launcher
can configure one named secondary on a separate loopback route. In this
pilot each child assignment can request it once with a bounded text task:
no snapshots, provider credentials, session state, or other context are
copied. The operator reviews the exact outgoing task and, separately, the
exact secondary report before it goes back to the child. The root follows
the job to surface pending reviews; waiting on the operator has no timer.
Without a Knowledge grant the leaf has no tools. The child has only that request tool on its initial
call, and its final call is tool-free. The nested path uses at most three
model calls in the text-only path.

When project Knowledge is also enabled, the root can add
`knowledge: { target, scope }` to `harmony_primary_child`'s `open` call.
The target is `child` or the configured `secondary`; the scope names
exact `read` IDs, a `write` subset and `revisions` for existing records,
for example:

```json
{
  "action": "open",
  "task": "Read the review note and create the proposed follow-up.",
  "files": [],
  "knowledge": {
    "target": "secondary",
    "scope": {
      "read": ["note:review", "note:follow-up"],
      "write": ["note:follow-up"],
      "revisions": [{ "resource": "note:review", "revision": "836d1157dc68bd1bbb8c53b8b2c2c294" }]
    }
  }
}
```

Use a real current revision, not the example. Only the designated recipient
gets Knowledge read/write tools. The branch cannot approve plans, maintain
archives, access files through Knowledge, or expand the reviewed scope.
An unpinned writable ID can only be created, not used to open an existing
record. See [pyramidal Knowledge authority](project-knowledge.md#authority-across-pyramidal-branches).

Stopping the job, switching the root binding, or revoking the child or leaf
definition closes the subtree. While the assignment is active, the host
monitors the bound destination and definitions during approval waits and
provider calls. Rust verifies the named secondary profile before consent
and rechecks authority before sends. A report not projected to the pinned
root destination is discarded and cannot be replayed. Revocation cannot
retract bytes already sent to their approved recipient.

## Verification and rollout

The scoped pilot was verified in Pi with GPT-6 Luna as the real root and
loopback fixtures playing the child and secondary roles. Luna opened
both independent assignments before following either. Each branch
required separate consent for its child input, secondary task, and
returned secondary report. Luna carried only the approved synthetic
conclusion from the first turn into the second, then combined the two.
The fixture checked that neither branch received the other branch's
snapshot, that the secondary received neither snapshot, and that no
project file was created or changed.

The automated Pi and Rust checks cover normal-mode exclusion, hierarchy
depth, named policies, authorization without saved grants, stale owner or
destination, revocation during the secondary request, and one-time report
delivery. Without a Knowledge grant the original read-only guarantee
still applies. A reviewed Knowledge grant only permits exact record
mutations. Unrestricted agents, separately
configured real downstream models, and scheduled or cross-project work
are outside this verification. The pilot remains opt-in.
