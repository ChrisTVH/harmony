# Read, find and edit project files in Pi

Work from the selected project, not your home directory. Harmony tools
resolve relative inputs from Pi's working directory and enforce the
[launcher policy](../reference/permissions.md).

## Find and read

Ask Pi to list a directory, find files by glob, or search file contents.
These use `harmony_ls`, `harmony_find` and `harmony_grep`, respectively.
Only a nonrecursive listing can prompt for approval; it authorizes one
page, not search, file contents or child access.

For a text file, ask for the lines you need. For a PDF, request a page.
With a vision model, Pi can show supported images and render PDF pages
after an operator review if required. Use the [file format catalogue](../../developer/reference/read.md#readfile) and
[discovery limits](../../developer/reference/discovery.md) when a selection is refused or truncated.

## Review and apply a patch

Set `HARMONY_APPLY_PATCH_TRUSTED=1` and an absolute
`HARMONY_APPLY_PATCH_ROOT` only for a project you trust. Ask Pi to preview
the edit. Check the workspace and every diff before accepting;
syntax checking alone never verifies the plan or writes files.

If the plan is stale, preview it again. If Harmony reports a partial or
unknown outcome, inspect the workspace before requesting another edit.
Ordinary mode is not a sandbox or a transaction; see
[dedicated tmpfs confinement](../../developer/reference/patch.md#optional-confinement-on-a-dedicated-tmpfs)
and the [patch reference](../../developer/reference/patch.md#failure-and-recovery).
