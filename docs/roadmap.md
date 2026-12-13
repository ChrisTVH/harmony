# Pi tool replacement queue

Replace tools by responsibility, not by copying Pi's internal implementation.
Keep each native tool available until its Harmony counterpart is usable and
verified through Pi. This queue does not change global Pi settings.

| Order | Native capability | Harmony scope | Acceptance gate |
| --- | --- | --- | --- |
| Now | `bash`, optional `powershell` on Linux | `terminal`: start, continue, poll, close pipe input, cancel; pipe and PTY modes | The same process accepts input on a second call; limits, exit and cleanup work. Shell selection and Windows are not included. |
| Implemented | `read` | [Bounded text ranges and image attachments](read.md) | Verified through Pi with native tools disabled in a temporary workspace. |
| Verified | `edit`, `write` | `patch` creates and edits text files with explicit approval, including missing destination directories. | Verified with Luna in Pi: read, edit disjoint blocks, rewrite, and create a file with missing parents. |
| Next | Optional `grep`, `find`, `ls` | Local discovery: content matching, path matching and directory listing | Verify ignore rules, hidden files, output bounds and links in real projects. |
| 5 | Native tool catalogue | Validate a Harmony-only Pi profile | Test real tasks through Pi with `--no-builtin-tools`; keep a normal Pi launch available for rollback. |

Use `--exclude-tools edit,write` in a Pi launch where Harmony patch is enabled
for a trusted workspace. This replaces the usual text editing workflow, not
Pi's permission model, fuzzy matching, or arbitrary writes outside the root.

During rollout, `--exclude-tools bash,powershell` is the narrow terminal
cutover after the operator enables and verifies Harmony. Do not use
`--no-tools`, which also disables Harmony. Pi's `!` shell shortcut and
other extensions are separate entry points; changing the tool catalogue is not
sandboxing. Web search and patch syntax already have Harmony operations.
