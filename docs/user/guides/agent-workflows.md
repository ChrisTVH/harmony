# Choose an agent workflow

Both modes have one user-facing primary. It owns the final result and is the
only agent that can receive your [Memory](memory.md). Agent roles do not
grant permissions on their own.

## Normal mode

Use normal mode for an assignment that one primary can lead directly. The
primary can complete it itself or send a bounded assignment to a configured
secondary. A secondary reports back to that primary and does not delegate.
No orchestration switch is needed.

For example, ask the primary to review an API change and delegate a focused
test review. The secondary can report findings or propose a change; a report
is not permission to apply it. [Configure a secondary](secondary.md).

## Pyramidal mode

Use pyramidal mode when independent branches benefit from their own leads.
The interactive root sends assignments through a configured child-primary
route. Each branch runs independently and can use its authorized secondary;
secondaries are leaves.
The root integrates the reports and decides what to do next.

This mode is opt-in and starts in a fresh root session. It needs a verified
project root, an explicit backend, a named launch profile, and a configured
child route. Operator reviews still apply to assignments and protected
transfers. A child receives the approved inputs, not the root's
conversation, credentials, saved approvals, or personal Memory. No job
resumes on its own after reopening.

For a report-only reviewer, set `"patch_syntax": true` in the child launch
descriptor and allow `patch.syntax` on `patch` in both profiles. The child
can check one patch's grammar, then return a report. It cannot read the
patch targets, verify applicability, or apply the patch. This pilot is not
combined with Knowledge or a delegated secondary.

To let the delegated secondary check grammar instead, set
`"patch_syntax": true` inside the `secondary` descriptor. The root,
child, and leaf policies must allow `patch.syntax` on `patch`. The
operator still reviews the exact assigned task and the returning report;
the checker remains read-only and cannot be combined with Knowledge.

- [Agent configuration](../reference/agents.md)
- [Pyramidal launch contract and limits](../../developer/design/primary-orchestration.md)

## Share project state

Use [Project Knowledge](knowledge.md) for durable handoffs in either mode.
Pass exact record IDs and revisions rather than copying an entire
conversation. Only the user-facing primary can present a plan revision for
approval; a child's title does not give it root authority.
