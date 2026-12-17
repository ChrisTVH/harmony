# Secondary agent sessions

The target is a first-class child session in Harmony, not a parser for a
bundle of snapshots and not a saved copy of the last assignment. The
primary chooses a specialist by ID and sends a plain-text prompt. A follow-up
addresses the child session ID; Harmony opens that child's own history.
Project files are requested through tools when needed. Snapshots remain
an optional, narrower mode for frozen evidence.

## Reference and scope

OpenCode 2.5.1
[dispatches a prompt in a child session](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/tool/plugin/subagent.ts#L98-L187)
and [derives available tools from a common registry](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/context.ts#L166-L211).
Harmony adopts those behaviors, not OpenCode's operator or credential model.

- **Session:** bind each child to its parent session and branch, agent ID,
  project, approved provider route and authority. Never copy the parent
  transcript. Keep the child's model and thinking setting pinned at launch
  unless explicitly reconfigured in a new child session. Cancellation must
  stop further dispatch and block stale output from reaching a new recipient.
- **Tool catalogue:** start from the same tool definitions as the primary.
  Attach handlers that act as the child, never as the primary. Don't advertise
  tools without a child-safe handler and an available backend. Provider
  compatibility and the role's effective policy still limit availability.
- **Permissions:** share the project/global baseline, not the primary
  agent's Markdown overrides or its saved approvals. Apply the specialist's
  rules within the project, launcher and managed-policy ceilings. Recheck the
  concrete action and resource immediately before an effect and before
  disclosure. An explicit deny remains a deny; an ask goes to the operator.
- **Hard exclusions:** no Secret, personal Memory, inherited credentials or
  authority to approve plans. Apply these restrictions at dispatch, including
  indirect execution through Code Mode and MCP. Don't promote plugin or shell
  access that bypasses the child's authority.
- **Pyramid:** capability reuse does not change who can delegate or approve.
  Route assignments and questions through the authenticated parent; keep
  nested delegation within the existing depth and role restrictions.
- **Evidence:** reports, file contents and prior assistant messages remain
  untrusted evidence. Only the approved task and trusted guidance act as
  instructions, and neither can grant permissions.

## First-class child session contract

- Store a durable child ID, a verified parent session and originating branch,
  a project identity, an agent ID, and the child's pinned generation settings.
  Opening the parent must not automatically dispatch work to its children.
- Maintain the child's own sequence of turns. The parent appends a prompt
  by child ID and receives a bounded report; it does not supply transcript
  text or ingest the child's full history. Persist only history allowed by
  the child's retention and data-delivery policy, not credentials, private
  operator inputs, scratch, or raw tool buffers.
- Manage child sessions through Harmony's session lifecycle: list and reopen
  under the owning parent, cancel in-flight work, and account for descendants
  in archive, restore, and deletion. No foreign parent, project, or branch
  may reopen a child. A provider or permission change cannot silently grant
  broader access to the child's old history.
- Prove restart and multi-turn continuation in Pi: reopen the same child
  after several exchanges, verify its earlier authorized turns are restored,
  and prove that a second parent cannot use the ID or receive its report.
  The current round checkpoint and latest exchange do not satisfy this test.

## Implementation slices

1. **Implemented:** The existing delegate entry point sends a direct prompt
   and can restore the previous approved exchange, without requiring snapshots.
   A first-class child session and its full lifecycle are still pending.
2. **Implemented:** `harmony_read` offers exact, reviewed text reads to
   ephemeral jobs. `harmony_check_patch_syntax` shares the primary's syntax
   contract without previewing or applying patches.
3. **Implemented:** `harmony_ls` offers exact, nonrecursive directory
   listings to opted-in ephemeral jobs. Both Read and Discover must allow
   the directory, its ancestors and each included entry. Recheck authority
   before delivering each page. Saved approvals do not count.
4. **Pending:** Extend Discovery to Find and Grep only after checking
   secondary policy before traversing subtrees or opening ignore files.
   Then extend the common catalogue to scoped Patch and the other supported
   tools. Validate read-only and implementer profiles independently. Do not
   enable Terminal, Code Mode, MCP or nested effects without equivalent
   enforcement through their indirect routes.

This is not full catalogue parity. Existing snapshot, Knowledge and
pyramidal routes keep their restrictions until they move to the common
registry. A persistent child currently restores the last approved
exchange, not a full transcript or tool buffers. The backend currently
retains the selected primary profile as a ceiling; separating that
ceiling from the primary's own overrides is part of the remaining work.
