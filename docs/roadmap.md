# Harmony roadmap

This is the project-level roadmap, not the per-session
[plan tool](plan.md) or a record of work in progress.

## Available on Linux

Harmony covers the native-tool workflows in the table. It is not a drop-in
replacement for every Pi feature or every detail of OpenCode.

| Pi workflow | Harmony counterpart |
| --- | --- |
| Read a file or attach visual evidence | [Read and View](read.md) |
| Edit or create text files | [Patch preview and application](patch.md) |
| List, find, or grep the workspace | [Discovery](discovery.md), including exact approval for one listing page |
| Run a command, send input or poll a PTY | [Terminal](terminal.md), including an opt-in Bubblewrap profile |

A [Harmony-only Pi launch](setup.md#launch-without-native-tools) can hide
the native tools. The original profile remains a fallback. Web search and
fetch, Questions, and branch plans extend the available workflows rather
than standing in for native file or shell tools.

Pi operators using a named profile can [save and revoke exact grants](permissions.md#remember-an-operator-approval-in-pi)
for text reads, nonrecursive listing pages, and Questions. Visual and
sensitive-effect approvals are never saved by Pi. The [primary profile](permissions.md#primary-tool-catalogue-in-pi) also limits the visible tool catalogue and validates effects against the selected rules.

[Read-only secondary agents](secondary.md) can analyze approved snapshots
and pause for one operator answer when permitted. The launcher can make
multiple profiles selectable, each with exact snapshot paths and a
question flag. Opted-in profiles can also propose an inert patch or
review its sealed text. They use a separate model endpoint and do not
inherit the primary's conversation or credentials.

## Next work

1. Extend [Patch confinement](patch.md#optional-confinement-on-a-dedicated-tmpfs)
   beyond dedicated tmpfs if a suitable boundary is available. Ordinary
   project directories still require a trusted workspace.
2. The [native JSON syntax check](secondary-checks.md) works on approved
   snapshots. Evaluate external validators and brokered application
   separately; neither is exposed by textual review.
3. The [read-only automation evaluation](automation-evaluation.md)
   now has offline fixtures. Keep the pilot disabled until real wake,
   project and profile authorization, and crash-recovery gates are met.
   [Manually resumed persistent goals](persistent-goals.md) remain separate
   and do not grant automation authority.

4. The [primary orchestration mode design](primary-orchestration.md)
   separates normal sessions from an opt-in root orchestrator. Define
   branch authorization and prove the child lifecycle in Pi before
   enabling it.

These next steps are not available capabilities until implemented and verified.

## Code Mode

- The [opt-in Code Mode adapter](codemode.md) composes policy-allowed
  read-only tools in Pi's native sandbox.
- Code Mode jobs continue after the foreground wait and report completion
  to their originating session. Stop jobs from Pi. Reopening recovers recorded
  status only; an interrupted interpreter is not replayed.
- Optional foreground data cells persist bounded JSON along the active branch.
- Optional lexical cells restore idle QuickJS variables and closures without
  replaying source.
- The optional continuation restores a suspended generator or replays an
  async script, reusing confirmed receipts. Read-only syntax checks, bounded
  Find and Grep searches, and List pages can survive Pi and return their original
  receipts after reopening. Discovery outputs are authorized again and projected
  to the approved recipient
  without entering Pi history as tool output.
- The [foreground web pilot](codemode.md#review-one-web-operation) asks the
  operator to approve a declared fetch or search, or select from a fixed
  batch of up to three. Its output is delivered once to the approved model
  without saving it in Pi's tool history.
- The [Patch pilot](codemode.md#review-one-patch) previews one literal
  proposal for human approval and records only a status. It cannot run
  scripts or join a web batch.
- The [isolated Terminal pilot](codemode.md#review-one-isolated-terminal-command)
  reviews one foreground command. The private terminal is not reusable and
  its output is not persisted as a tool result.
- [Effect recovery](codemode.md#recovery-after-an-interrupted-effect) includes
  an opt-in operator command for status-only Patch receipts after reopening.
  Web and Terminal remain connection-scoped; no effects replay after reopening.
- The [secondary pilot](codemode.md#approve-one-secondary-operation) supports
  one reviewed analysis or text-only model call through an eligible profile.
  The [fixed two-stage pilot](codemode.md#approve-a-fixed-two-stage-composition)
  validates reports locally and requires separate approval of the synthesis
  disclosure. The [temporary worker pilot](codemode.md#approve-two-tasks-for-the-same-temporary-secondary)
  binds two individually approved tasks to the same verified scope.
  The [parity review](codemode-parity.md) records the remaining differences;
  general orchestration and interpreter-facing agent calls remain pending.
