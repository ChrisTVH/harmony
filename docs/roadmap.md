# Pi tool replacement queue

Replace tools by responsibility, not by copying Pi's internal implementation.
Keep each native tool available until its Harmony counterpart is usable and
verified through Pi. This queue does not change global Pi settings.

| Order | Native capability | Harmony scope | Acceptance gate |
| --- | --- | --- | --- |
| Now | `bash`, optional `powershell` on Linux | `terminal`: start, continue, poll, close pipe input, cancel; pipe and PTY modes | The same process accepts input on a second call; limits, exit and cleanup work. Shell selection and Windows are not included. |
| Next | `read` | Bounded file reads, text ranges and image attachment support | Pi can inspect real text and image fixtures; limits and inaccessible paths return clear errors. |
| 3 | `edit`, `write` | Retire both from the Harmony-only profile once `read` is ready. The existing `patch` tool already creates and edits files with explicit review. | Verify read, create, and edit in Pi with the native write tools disabled. |
| 4 | Optional `grep`, `find`, `ls` | Local discovery: content matching, path matching and directory listing | Verify ignore rules, hidden files, output bounds and links in real projects. |
| 5 | Native tool catalogue | Validate a Harmony-only Pi profile | Test real tasks through Pi with `--no-builtin-tools`; keep a normal Pi launch available for rollback. |

During rollout, `--exclude-tools bash,powershell` is the narrow terminal
cutover after the operator enables and verifies Harmony. Do not use
`--no-tools`, which also disables Harmony. Pi's `!` shell shortcut and
other extensions are separate entry points; changing the tool catalogue is not
sandboxing. Web search and patch syntax already have Harmony operations.
