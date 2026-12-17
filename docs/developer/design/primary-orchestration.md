# Primary orchestration design

Normal mode is the default. Pyramidal mode allows the interactive root to
coordinate bounded child assignments in a fresh, explicitly configured
session. See [agent workflows](../../user/guides/agent-workflows.md) for the
operator view.

## Modes

| Mode | Enabled by | Root primary | Child primary | Secondary |
| --- | --- | --- | --- | --- |
| Normal (default) | Current Pi launch | Uses its own tools and may delegate to its configured secondaries | Not available | Works only on its assigned job |
| Pyramidal (opt-in) | Operator selects a trusted launcher profile for a new root session | May request a named child primary and keep working after the operator approves that assignment | Runs in an independent session and may coordinate its own eligible secondaries | Remains a leaf; cannot open or control another session |

A primary definition describes a role; it does not choose the launch mode.
A model reply, project file, saved goal, or secondary report cannot enable
orchestrator mode. In normal mode, the host does not register child-primary
operations and the broker rejects attempts to invoke them. A child runs
with a normal-mode tool surface, not with a copy of the root's orchestrator
authority. Switching modes requires a new root session; reopening does not
upgrade a session or restart a job.

## Decision ownership

The root primary is accountable for the plan, delegated assignments,
evaluation, retries, and final integration. Assignment, secondary dispatch,
and report release have separate reviews. Scope expansion and a change of
recipient require a new review. The permissive mode does not bypass these checks.
The broker enforces the authorized scope and all live policies; the root cannot grant
authority it does not have or pass standing approvals, credentials or
private history to children. [Memory](../../user/guides/memory.md) is only
available to the user-facing root primary; child primaries and secondaries
receive neither its tool, index, nor statements through delegation.

## Hierarchy and limits

Use one level of primary children. If the root is depth zero, a child
primary is depth one and its secondary is depth two. The root may also
have its own secondary at depth one. An explicit operator approval covers
one child assignment, not every future request to that child.

```text
Root primary (continues after dispatch)
├── Root's own secondary, if authorized
├── Child assignment A (independent context)
│   └── A's own secondary, if authorized
└── Child assignment B (independent context)
    └── B's own secondary, if authorized
```

Each root session configures a single child route. Separate approved jobs use
independent contexts for that route. The coordinator permits up to two live
jobs and four admitted assignments; a pending review reserves a slot.
The basic text-only path uses one child call, or at most three calls when
the child invokes its configured secondary. The Knowledge path has its own
bounded tool loop. Operator review does not spend a model call.

The child cannot dispatch another primary. Apart from exact reviewed
Knowledge grants, a branch cannot mutate project records or perform live
effects. It does not receive shell, web, MCP, or external-directory tools.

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
Child assignments use fresh in-memory contexts; they do not reopen or move
existing transcripts.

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

## Launch and execution

The Pi adapter is off by default. Its test gate requires a new root session,
an interactive operator, a named policy, a verified project, an explicit
Harmony binary and one launcher-configured child primary. The trusted
launcher sets `HARMONY_ORCHESTRATOR_PILOT=1` and supplies the reviewed
`HARMONY_ORCHESTRATOR_CHILD` descriptor; neither is a project instruction. The child route is IPv4 loopback only, with no inherited credentials. Pi reviews
the task, endpoint, child instructions and exact text before dispatch. Rust
resolves and authorizes snapshots; the adapter verifies the current bytes
and file identity again before dispatch and before report delivery. A
replacement with the same bytes is not the same approved file.

The trusted launch descriptor is a JSON object of at most 4,096 bytes.
Unknown fields are rejected.

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Configured child agent ID, distinct from the root. |
| `profile` | string | yes | Named launcher policy for the child. |
| `model` | string | yes | Model name sent to the configured endpoint; 1–128 characters. |
| `url` | string | yes | HTTP route at `127.0.0.1` with an explicit port, ending in `/chat/completions`. No username, password, query or fragment. |
| `files` | array<string> | yes | Up to four distinct exact project-relative paths eligible for reviewed snapshots; may be empty. |
| `patch_syntax` | boolean | no | Advertise one grammar-only Patch Syntax check when the root and child policy allow `patch.syntax` on `patch`. Report-only assignments, no Knowledge or secondary delegation. Defaults to false. |
| `secondary` | object | no | Optional leaf with its own `id`, `profile`, `model` and `url`. Its ID, profile and route must be distinct from the child's. May set `patch_syntax: true` for the grammar-only leaf pilot. |

For example, a trusted launcher can supply this descriptor for a local
reviewer with no eligible file snapshots:

```json
{"id":"release-reviewer","profile":"release-reviewer","model":"local-review","url":"http://127.0.0.1:8080/v1/chat/completions","files":[]}
```

The root can open an assignment and continue after approval; it can list,
follow, or stop assignments. The operator can stop one with
`/harmony primary stop <job-id>`. Switching the session, Pi branch or model
closes the coordinator. Only a bounded, transient report reaches the
originating root, once. No assignment resumes automatically after reopening.
A report-only child is tool-free unless `patch_syntax` is enabled and
both the root and child policies allow it. The opening review names this
capability. The child may send one bounded patch text to the same Rust
grammar parser used by direct secondaries. Invalid or over-budget input
returns a bounded diagnostic, not a grant to try again. After the receipt,
the final provider request has no tools. Harmony checks the project, profiles,
recipient, and permission before parsing and before sending the receipt
or delivering a report. It does not inspect patch targets, check
applicability, or grant any edit or shell authority.

[OpenCode 2.5.1 checks the selected agent and parent-owned session when
launching a subagent](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L98-L125).
Its [Patch tool authorizes the exact edit targets before file
changes](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/patch.ts#L196-L216).
Harmony is narrower here: the child-primary route exposes grammar
validation, never OpenCode-style live editing. Its ancestor remains a
ceiling rather than handing the branch a new independent policy.

A trusted launcher can configure one named secondary on a separate
loopback route. Each child assignment can request it once
with a bounded text task:
no snapshots, provider credentials, session state, or other context are
copied. The operator reviews the exact outgoing task and, separately, the
exact secondary report before it goes back to the child. The root follows
the job to surface pending reviews. A queued review revalidates current
authority before showing its text and again before accepting a decision.
Waiting on the operator has no timer.
Without Knowledge or an explicit `secondary.patch_syntax` opt-in, the
leaf has no tools. The child has only the delegation tool on its initial
call, and its final call is tool-free. The text-only path uses at most
three model calls.

The leaf pilot adds at most one grammar check (four model calls in total).
It requires Allow for `patch.syntax` on `patch` from the root, intermediate
child, and leaf policies. Leaf frontmatter can explicitly deny that
action. The opening review and the separate outgoing task review identify
the capability. The leaf receives none of the child's files or history.
The grammar receipt stays in that leaf exchange; only the separately
reviewed leaf report returns to its parent. Harmony revalidates authority
before parsing, before subsequent model requests, and before report
delivery. The pilot cannot be combined with Knowledge and does not
grant file access, patch application, or further delegation.

[OpenCode 2.5.1 checks nesting depth and the selected agent at each
dispatch](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L80-L109).
Harmony keeps a single configured leaf, preserving every ancestor as
a ceiling in addition to the leaf's own rules.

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

## Verification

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
