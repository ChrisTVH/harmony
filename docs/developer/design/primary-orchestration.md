# Primary orchestration design

**Status:** mode design only (10a). No new mode, permission, tool, or
background runner is available yet. The current primary and secondary
workflow is unchanged.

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

## Follow-up gates

- **10b:** specify the branch policy and sealed disclosure contract,
  including how to revalidate authority, destinations and resource
  identity before each effect and delivery. An ancestor is a ceiling,
  never the sole approval, and saved approvals do not transfer.
- **10c:** build admission, execution and tracking with immutable
  parent/child ownership, explicit stop state and bounded report delivery.
  Define how a cancelled branch invalidates its descendants. No automatic
  restart or hidden retry.
- **10d:** use synthetic providers in Pi to prove normal-mode rejection,
  independent child progress, exact disclosure, a secondary on each
  permitted branch, and isolation under cancellation, stale receipts,
  budget exhaustion and destination change. Enable the mode only after
  these checks. Keep scheduled wake and cross-project orchestration out
  of that test and rollout.
