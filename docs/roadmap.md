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
| List, find, or grep the workspace | [Discovery](discovery.md) |
| Run a command, send input or poll a PTY | [Terminal](terminal.md) |

A [Harmony-only Pi launch](setup.md#launch-without-native-tools) can hide
the native tools. The original profile remains a fallback. Web search and
fetch, Questions, and branch plans extend the available workflows rather
than standing in for native file or shell tools.

## Next work

1. Review an exact nonrecursive directory listing independently of recursive
   searches. A listing grant must not authorize `find` or `grep`.
2. Add an operator interface to save and revoke narrow grants for the actions
   that already support them. Do not persist visual or sensitive-effect
   approvals.
3. Integrate an OS-enforced terminal profile and verify what the child can
   reach. A controlled working directory and a filtered tool catalogue do
   not count as isolation. Patch write confinement under concurrent external
   renames is a separate problem.
4. Add explicit primary and secondary agent lifecycles only after the
   boundaries are enforceable. Secondary agents should start read-only,
   with scoped tools and no inherited approvals or credentials.
5. Treat persistent goals and automation as separate work, not features of
   a branch checklist.

These items are not available capabilities until implemented and verified.
