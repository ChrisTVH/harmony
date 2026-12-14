# Pi tool replacement queue

Replace tools by responsibility, not by copying Pi's internal implementation.
Keep each native tool available until its Harmony counterpart is usable and
verified through Pi. This queue does not change global Pi settings.

| Order | Native capability | Harmony scope | Acceptance gate |
| --- | --- | --- | --- |
| Verified | `bash` (Linux) | `terminal`: Bash or POSIX shell, pipe and PTY modes, input, output paging and cancellation. | Verified through Pi with native Bash disabled. Native PowerShell is excluded from the Linux profile; no Windows backend. |
| Implemented | `read` | [Bounded text ranges and image attachments](read.md) | Verified through Pi with native tools disabled in a temporary workspace. |
| Verified | `edit`, `write` | `patch` creates and edits text files with explicit approval, including missing destination directories. | Verified with Luna in Pi: read, edit disjoint blocks, rewrite, and create a file with missing parents. |
| Verified | Optional `grep`, `find`, `ls` | [Local discovery](discovery.md): content matching, path matching and directory listing. | Tested via JSONL and with Luna in Pi without native tools. |
| Verified | Native tool catalogue | Harmony-only Pi profile for Linux. | Verified provider-facing tool declarations in fresh and resumed sessions, including without explicit write/terminal opt-in. |

Use `--exclude-tools edit,write` in a Pi launch where Harmony patch is enabled
for a trusted workspace. This replaces the usual text editing workflow, not
Pi's permission model, fuzzy matching, or arbitrary writes outside the root.

During rollout, `--exclude-tools bash,powershell` is the narrow terminal
cutover after the operator enables and verifies Harmony. Do not use
`--no-tools`, which also disables Harmony. Pi's `!` shell shortcut and
other extensions are separate entry points; changing the tool catalogue is not
sandboxing. Web search and patch syntax already have Harmony operations.

## Use a Harmony-only launch

Use `--no-builtin-tools --no-mcp --exclude-tools read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search`
with the installed Harmony package. The denylist also filters a resumed
session's tool selection. Keep a separate native launch for rollback. Parity
is for the Linux workflows described above, not all Pi features. This is
a tool selection, not sandboxing; keep trusted-workspace opt-ins explicit.

## Beyond native-tool replacement

[Web fetch](webfetch.md) is an opt-in companion to web search. Pi must
approve the exact HTTPS URL before network activity. HTML text reading does
not run code or load resources.

[Permissions](permissions.md) covers ordered local rules and cancellable,
untimed approvals in Pi. [Questions](question.md) shares the interaction
lifecycle, with a multipage form and explicit submission, but cannot
authorize another tool. A trusted launcher may select a named primary
permission profile.
Secondary-agent execution still requires OS-enforced scopes and must not
inherit approvals or credentials by default.

The [session plan](plan.md) follows Pi's active branch. It restores from
session entries when reopening or navigating, and is separate from operator
questions and persistent goals.

Prototype terminal isolation before adding subagents. Start with a read-only
project, private scratch space and home, and no network. Make any writable
build directory or network exception an explicit operator decision. Verify
what is visible inside the process and that descendants are cleaned up, rather
than relying on the Pi tool catalogue.

Keep patch execution under its existing trusted-project restriction while
evaluating a kernel-enforced boundary for mutable targets. The terminal
sandbox will not make the patch backend safe against concurrent external
relocation. The initial subagent profile should be read-only with a restricted
tool list, and should not inherit parent credentials or approvals. Keep
persistent goals and automation separate from the plan and agent lifecycle.
