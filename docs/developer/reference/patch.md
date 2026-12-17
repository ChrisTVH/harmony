# Patches

Inspect patch syntax, preview workspace changes, or apply a reviewed plan.
Pi exposes these as `harmony_check_patch_syntax`, `harmony_preview_patch`,
and `harmony_apply_patch`.

- [Inspect syntax](#patchcheck_syntax)
- [Preview a plan](#patchpreview)
- [Apply a plan](#apply_patch)
- [Patch dialect](#patch-dialect)

## `patch.check_syntax`

Parse a patch without opening any files. The required string
`patchText` contains the complete patch. The result lists up to 128
syntactic operations with `kind`, `path`, and one-based `line`; applicable
operations also show `to` or `hunks`. Paths are unverified. Grammar errors
return `invalid_patch` with the source line. A valid check is **not** a dry run.

```jsonl
{"id":"syntax","version":1,"operation":"patch.check_syntax","params":{"patchText":"*** Begin Patch\n*** Add File: notes.txt\n+Example\n*** End Patch"}}
```

## `patch.preview`

Build a read-only plan from the actual workspace. Takes the same
`patchText` argument, with relative paths. The result identifies the
`workspace`, the per-operation `diffs` and an `approval` identifier.
New directories are part of the review. Nothing is written.

| Setting | Default | Meaning |
| --- | --- | --- |
| `HARMONY_APPLY_PATCH_TRUSTED` | unset | `1` enables the existing trusted workspace mode; `tmpfs` requires the dedicated filesystem boundary described below. |
| `HARMONY_APPLY_PATCH_ROOT` | unset | Absolute, existing project directory other than `/`. The launcher supplies it, not the model. |
| `HARMONY_PATCH_RUSTFMT` | unset | Absolute executable path to trusted rustfmt. It formats surviving touched Rust files before preview, using Rust edition 2024 and default configuration. A formatter failure prevents writes. |

```jsonl
{"id":"preview","version":1,"operation":"patch.preview","params":{"patchText":"*** Begin Patch\n*** Add File: notes.txt\n+Example\n*** End Patch"}}
```

### Optional confinement on a dedicated tmpfs

Set `HARMONY_APPLY_PATCH_TRUSTED=tmpfs` and point
`HARMONY_APPLY_PATCH_ROOT` at the **root of an independent temporary tmpfs
mount**, not a directory within it. The launcher must provision the mount:
Harmony does not mount, unmount, copy back, or migrate a workspace.
Use a private mount without visible aliases or nested mounts. Leave
`HARMONY_PATCH_RUSTFMT` unset: strict mode does not run external formatters.

This mode verifies the opened directory against the kernel mount table.
It requires the entire tmpfs, private propagation, the requested mount
point, and unique mount IDs (Linux 6.8 or newer). A folder on an existing
filesystem, a bind mount of only part of a filesystem, or missing
kernel support is refused. The approval binds the strict mode, unique
mount identity and boot ID. There is no fallback to trusted mode, and a
legacy approval cannot be used here. A verified strict preview and its
applied receipt both include `confinement: "dedicated_tmpfs"`. Pi checks
the preview proof before displaying a confinement claim or requesting an
approval. It rejects a missing or mismatched proof rather than inferring
it from the environment. The ordinary trusted mode emits no such marker.

Under a stable mount topology, the kernel prevents moving an opened
workspace directory to a different filesystem. Together with
descriptor-relative operations that cannot cross mounts, this bounds
writes and cleanup to the dedicated tmpfs. Concurrent renames *inside*
that filesystem are still concurrent edits: there is no guarantee of
path-level atomicity or full rollback. This is not a defense against
administrators changing mount topology or exposing the same filesystem
through another namespace. A tmpfs is temporary, not a durable project
store.

The normal `1` mode is unchanged: use it only in a controlled,
trusted workspace. A bind mount or another name for an ordinary project
directory is not a substitute for this filesystem-wide boundary.

## `apply_patch`

Apply the exact plan after obtaining consent required by local policy. Pi may
skip a routine dialog for its bound workspace in permissive mode, but still
requires the exact plan and obeys managed reviews. Direct clients are
responsible for enforcing their own operator approval contract.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `patchText` | string | yes | — | Same patch as the approved preview. |
| `approval` | string | yes | — | Exact identifier from `patch.preview`; binds the plan and its file snapshots, not an authentication credential. |

The backend rebuilds the plan and rejects a mismatch with `stale_plan`.
A successful result reports diffs and changes in order, including any missing
parent directories it created. No move overwrites its destination. Oversized
diffs must be split, not truncated. The preview separates distant
edits into hunks when it can match unchanged lines within a bounded
lookahead. The formatter has a two-second budget per file and eight
seconds per batch, including setup. Reaping may take additional time. Pi can show provisional directive
counts while the model streams arguments. This display does not inspect
the workspace, verify the patch, request consent, or authorize a write.

### Failure and recovery

| Code | Meaning |
| --- | --- |
| `invalid_patch` | Bad syntax, arguments, encoding, or line endings. |
| `permission_denied`, `path_outside_workspace` | Rejected trust, scope, or filesystem boundary. |
| `context_mismatch`, `ambiguous_context` | Missing or nonunique hunk context. |
| `conflict` | Collision, stale preimage, missing expected entry, or busy root. |
| `limit_exceeded` | Planning or frame limit. |
| `approval_required`, `stale_plan` | Missing approval or a plan that is no longer the approved one. |
| `patch_boundary_unavailable` | The requested dedicated tmpfs could not be verified. No fallback. |
| `formatter_failed`, `io_error` | Formatter or filesystem failure. |
| `staging_unverified` | The new staging directory could not be identified. Inspect its parent before retrying. |
| `partial_apply` | Some changes occurred. Inspect `error.data.completed` and `error.data.failed` before retrying. |

A preview failing with `context_mismatch` may include a one-based
`error.data.candidate_line` in the original file, in addition to the
one-based patch line in `error.data.line`. It is a read-only suggestion
for a unique near-match after normalizing whitespace and selected
punctuation. It is omitted for ambiguous candidates, virtual files,
large inputs, and actual application. Re-read around the candidate and
submit a new exact patch; suggestions never authorize a write.

In Pi, a verified `partial_apply` result is an error with structured
details: confirmed operations in order, the failed step, the affected
`failed.path` when supplied, and whether a move's destination was written. Reports must match the approved plan.
A lost or unverified receipt is reported as `outcome_unknown` without
claiming what changed. Neither result is retried automatically.

Harmony serializes its own writers, plans before mutating, and checks
preimages. Individual replacements are atomic, not the whole patch. A move
creates its destination before removing its source. External processes do
not share Harmony's lock: use patch writes only in a workspace you control.
In trusted mode they are not confined against concurrent external directory
relocation. Neither mode guarantees rollback. Pi does not kill an in-flight write on
cancellation. Inspect the workspace if completion is partial or unknown.

For `patch.scratch`, distinguish `context_mismatch` from `ambiguous_context`.
Use the one-based `error.data.line` when available to locate the hunk.
`patch_work_limit` calls for fewer hunks, while `invalid_patch_text` means
the input text has inconsistent or unsupported line endings.

## Patch dialect

Surround directives with `*** Begin Patch` and `*** End Patch`.

| Directive | Body |
| --- | --- |
| `*** Add File: path` | Zero or more `+` lines. The destination must not exist. |
| `*** Delete File: path` | No hunk body. The source must be existing regular text. |
| `*** Update File: path` | One or more `@@` hunks. May begin with `*** Move to: path`; a move need not contain hunks. |

In a hunk, prefix context with a space, removals with `-`, additions with
`+`. An `@@ exact anchor` starts after an unambiguous anchor; matching
advances through the original lines, not newly inserted text. Use
`*** End of File` for a strict suffix match; insertion-only hunks require
it. Later directives see changes planned by earlier directives.
Shell wrappers are not accepted.

The apply phase supports up to 24 file operations, 64 new directories,
512 UTF-8 bytes per path, 1 MiB per file, 8 MiB in retained before/after
content, and 32 MiB of context-scan budget. File operations accept UTF-8,
preserve existing BOM/newline conventions where representable, and reject
mixed endings and unsupported binary or special files. New files and
parents use modes `0600` and `0700`, subject to the umask. Existing files
retain ordinary mode bits, owner and group or are not replaced.

Writable paths must stay under the authorized root. The backend refuses
traversal through links or mounts, ACLs it cannot preserve, case-folded or
unverifiable parents, and unsupported extended metadata. A replacement must
retain the SELinux label where applicable. Linux must support the descriptor
and no-replace operations Harmony needs; unsupported filesystems fail closed.
