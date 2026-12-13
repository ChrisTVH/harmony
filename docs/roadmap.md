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

[Operator questions](question.md) use Pi's selection and input UI and are
separate from security approvals.

Next, add a visible plan scoped to the current session branch, restoring it
from Pi session entries rather than from a global file. Set enforceable
working-directory and capability boundaries before adding subagents. Keep
persistent goals and automation separate from the plan and agent lifecycle.
