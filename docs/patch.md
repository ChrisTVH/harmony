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
| `HARMONY_APPLY_PATCH_TRUSTED` | unset | Set to `1` to enable workspace patching on Linux. |
| `HARMONY_APPLY_PATCH_ROOT` | unset | Absolute, existing project directory other than `/`. The launcher supplies it, not the model. |
| `HARMONY_PATCH_RUSTFMT` | unset | Absolute executable path to trusted rustfmt. It formats surviving touched Rust files before preview, using Rust edition 2024 and default configuration. A formatter failure prevents writes. |

```jsonl
{"id":"preview","version":1,"operation":"patch.preview","params":{"patchText":"*** Begin Patch\n*** Add File: notes.txt\n+Example\n*** End Patch"}}
```

## `apply_patch`

Apply the exact plan after the operator has reviewed the workspace and every
diff. Pi requires an interactive decision even when the policy allows the
route. Direct clients must obtain real consent before invoking it.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `patchText` | string | yes | — | Same patch as the approved preview. |
| `approval` | string | yes | — | Exact identifier from `patch.preview`; binds the plan and its file snapshots, not an authentication credential. |

The backend rebuilds the plan and rejects a mismatch with `stale_plan`.
A successful result reports diffs and changes in order, including any missing
parent directories it created. No move overwrites its destination. Oversized
diffs must be split, not truncated.

### Failure and recovery

| Code | Meaning |
| --- | --- |
| `invalid_patch` | Bad syntax, arguments, encoding, or line endings. |
| `permission_denied`, `path_outside_workspace` | Rejected trust, scope, or filesystem boundary. |
| `context_mismatch`, `ambiguous_context` | Missing or nonunique hunk context. |
| `conflict` | Collision, stale preimage, missing expected entry, or busy root. |
| `limit_exceeded` | Planning or frame limit. |
| `approval_required`, `stale_plan` | Missing approval or a plan that is no longer the approved one. |
| `formatter_failed`, `io_error` | Formatter or filesystem failure. |
| `partial_apply` | Some changes occurred. Inspect `error.data.completed` and `error.data.failed` before retrying. |

Harmony serializes its own writers, plans before mutating, and checks
preimages. Individual replacements are atomic, not the whole patch. A move
creates its destination before removing its source. External processes do
not share Harmony's lock: use patch writes only in a workspace you control.
They are not confined against concurrent external directory relocation, nor
can Harmony guarantee rollback. Pi does not kill an in-flight write on
cancellation. Inspect the workspace if completion is partial or unknown.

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
