# Harmony preferences

On Linux, starting a Harmony session creates a commented
`~/.pi/harmony/preferences.toml` if it is missing. Existing files are
never overwritten. Edit it to control whether Pi offers or reuses certain approvals and where it asks again.
They are not policy rules. They cannot change a launcher profile, allow a
denied action, or replace a mandatory approval.

In Pi, use `/harmony preferences show` to see the effective values.
Use `/harmony preferences reload` after editing the file.

## File format

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `version` | integer | yes | — | Schema version. Use `1`. |

Without a file, Harmony uses permissive mode. A malformed, unreadable
or unsupported file switches to strict mode, disables approval and credential reuse
and requires the extra SSH confirmations until corrected. Pi reports the
failure without displaying file contents. Preferences are global and
operator-owned; the file is not read from the project.

## `[features]`

Control access to the stored data without deleting it.

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `memory` | boolean | no | `true` | Allow local Memory operations. This is not consent to share Memory with a model. Disabling it revokes the current disclosure grant. |
| `knowledge` | boolean | no | `true` | Allow project Knowledge operations. Pi also requires the [Knowledge launch configuration](../guides/knowledge.md#enable-knowledge). |

```toml
[features]
memory = true
knowledge = true
```

An invalid preferences file disables both features until corrected.
Use `/harmony preferences validate` to check the file without applying it.
Reload is read-only; neither initialization nor loading opens SQLite.

## `[approvals]`

`mode = "strict"` keeps the normal approval dialogs.
`mode = "permissive"` (default) skips routine dialogs in interactive Pi sessions
for workspace Read and directory listings, workspace Patch, isolated
Terminal and configured public web operations. Find and Grep still
only search eligible workspace paths. This does not enable disabled
tools, expand their filesystem or network scopes, or change limits.

For Secret, the masked credential prompt and first-use SSH host trust
still require input. An SSH connection without initial commands can
use the credential dialog as consent to connect. Subsequent commands
follow the configured SSH policy. HTTP requests can reuse a valid
credential for the same registered binding without re-entering it. A changed
fixed request field requires a new approval; only the configured variable fields
may vary under a saved approval. Consent bundled with remembering a
credential expires with that credential. New credentials, cross-profile transfers, and local sudo
keep their reviews.

External reads always require approval for a new exact file and model
recipient under the launcher-authorized root. In permissive mode Pi
can save that approval for later sessions or use it once. Changing the
project, external root identity, profile, policy or model invalidates
reuse. Manage saved approvals with `/harmony permissions list` and
`/harmony permissions revoke`. Switching to strict mode suspends
reuse of those grants without deleting them. External writes and
unisolated Terminal are not enabled by this setting.

To select strict mode explicitly:

```toml
version = 1

[approvals]
mode = "strict"
```

## Session and project overrides

Use `/harmony preferences mode strict` or `permissive` for the current
open session only; `inherit` restores the project or global value. The
command cannot override the safe fallback for an invalid preferences file.

Trusted project overrides live in the same operator-owned global TOML, never
in the repository. Use `[[projects]]` with the exact canonical project
root (use `realpath`). Up to 16 distinct existing directories are supported.
Aliases, missing directories, and non-directory paths trigger the strict safe
fallback on startup or reload rather than silently using the global mode.
`/harmony preferences validate` previews the matching project and configured
mode without applying changes. On a match, a project mode
replaces the global mode unless the current session has an override.
Preferences never grant permissions beyond the launcher policy.

```toml
version = 1

[approvals.review]
web = true

[[projects]]
root = "/home/user/work/project"
mode = "permissive"

[projects.review]
patch = true
```

The available keys under `[approvals.review]` and `[projects.review]`
are `read`, `discovery`, `patch`, `terminal`, `web`, and `secret`.
A value of `true` keeps that tool family's strict-mode dialogs even in
permissive mode. It does not turn existing Allow rules into Ask or remove
eligible saved decisions. A project cannot clear a global exception.

## `[approvals.low_risk]`

Remember choices only for eligible Pi-managed approvals in exact scopes.

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `remember_text_reads` | boolean | no | `true` | Offer and reuse exact workspace text-range approvals. |
| `remember_directory_listings` | boolean | no | `true` | Offer and reuse approvals for an exact nonrecursive workspace directory page. |
| `remember_questions` | boolean | no | `true` | Offer and reuse approval to open questionnaires. Answers still require submission. |

Disabling a setting suspends that kind of Pi-managed approval. It does
not delete persistent grants or change the launcher policy.

## `[approvals.moderate_risk]`

Ask again for an authenticated read-only remote operation.

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `confirm_ssh_listings` | boolean | no | `false` | Require a fresh review for every permitted SSH directory listing. With `false`, initial session consent can cover ordinary listings. |

## `[approvals.high_risk]`

Restrict reuse around credentials or commands.

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `remember_http_approvals` | boolean | no | `true` | Offer and reuse eligible exact Secret HTTP approvals in the current Pi session. |
| `reuse_http_batch_review` | boolean | no | `false` | Let an approved Secret batch cover its exact, static HTTP steps without asking twice. It is not a session approval: referenced output, one-shot credentials, managed reviews and explicit per-tool review still follow their own rules. |
| `remember_ssh_approvals` | boolean | no | `true` | Offer and reuse eligible SSH session or exact command approvals. Does not remember the SSH password. |
| `remember_sudo_approvals` | boolean | no | `true` | Offer and reuse approval for the fixed local process diagnostic. Does not remember the sudo password. |
| `remember_http_credentials` | boolean | no | `true` | Let the operator opt into temporary retention for eligible profiles. Disabling this revokes remembered HTTP credentials on reload. One-shot profiles never retain them. |
| `confirm_ssh_commands` | boolean | no | `false` | Require a fresh review for every permitted remote command, including previously approved exact commands. |

## `[tools.read]`

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `default_lines` | integer | no | `2000` | Lines per text page when a read omits `limit`; range 1–2000. An explicit limit wins and the byte cap still applies. |

## `[tools.terminal]`

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `foreground_wait_ms` | integer | no | `5000` | Initial wait before handing a running command to the background; range 0–15000 ms. Explicit `waitMs` or `background` wins. Does not change the command's lifetime. |

## `[harness]`

| Field | Type | Required | Default | Meaning |
| ----- | ---- | -------- | ------- | ------- |
| `announce_instruction_reload` | boolean | no | `true` | Add a new informational notice when Harmony instructions change. Does not stop reloads, remove existing notices or suppress validation warnings. |
| `announce_terminal_job_start` | boolean | no | `true` | Show the informational toast when a Terminal job moves to the background. Completion notices, job tracking and the stop command remain available. |

## `[knowledge_retention]`

```toml
[knowledge_retention]
max_archived_records = 2000
task_archive_after_days = 7
draft_archive_after_days = 30
purge_after_days = 30
```

The three day settings are whole days (1–3650), global for projects
using Knowledge. All settings default independently if omitted. The task clock starts
when a task is completed or cancelled and resets on reopening. The draft
clock measures inactivity, not reads. The purge clock starts at archival,
not creation.

Manual cleanup and opt-in startup archival share the same task and draft
thresholds. Notes and approved plans in progress are never archived by these
timers. The recovery window applies to regular and group purge. Early purge
still needs its separate permission and confirmation; no purge runs
automatically. Changing a relevant threshold invalidates an outstanding
review, even if the candidate list is unchanged.

The archive cap is per project (1–10,000), across archived notes, tasks
and plans, including old archives without a date. The private approved
baseline does not occupy an extra slot. If a manual or startup archive
batch cannot fit, none of it is archived. Closing, rejecting or replacing
a plan must have room for the entire plan and its active linked tasks.
Lowering the cap never deletes existing records. Restore (subject to the
active quota) and separately reviewed purge remain available to free room.

## `[session_retention]`

```toml
[session_retention]
auto_cleanup = true
confirm_auto_cleanup = true
notify_auto_deletion = true
archive_after_days = 30
delete_after_days = 30
startup_check_hours = 24
```

Harmony checks at Pi startup, at most once per configured interval
(0–720 hours; `0` is manual-only). Automatic cleanup is on by default,
but Pi shows the separate archive and permanent deletion counts and asks
before applying. `confirm_auto_cleanup = false` allows unattended cleanup.
Pi notifies after a successful automatic permanent deletion unless
`notify_auto_deletion = false`. Nothing runs while Pi is closed.

- `archive_after_days` counts days since the last write to a live session.
  `delete_after_days` starts **when Harmony archives it**, not when it was
  last used. Both accept 1–3650 days. A new archive is never purged in the
  same pass. Invalid preferences disable retention.
- `/harmony sessions cleanup` runs the same policy immediately and always
  asks before applying, even with automatic confirmation disabled. A change
  to the retention preferences during review cancels that pass.
  `/harmony sessions retention-preview` is a read-only count of inactive
  transcripts; it does not guarantee that they are eligible to archive.
- For [child families](../guides/secondary.md#archive-or-restore-an-entire-family),
  the same archive threshold applies to the most recent write among all
  members. At most one verified family from the current project is archived
  per pass. `delete_after_days` applies only to ordinary session archives;
  purging a family always requires a separate explicit confirmation.
- A session becomes a regular gzip file under
  `~/.pi/harmony/sessions/archived/`, named
  `<archive-epoch-ms>_<original-name>.jsonl.gz`. The original JSONL bytes are
  streamed to a temporary compressed file, then decompressed and compared
  by SHA-256 and byte count. Harmony publishes the verified copy without
  overwriting an archive, syncs it to disk, and only then removes the
  unchanged original. Compression is not encryption. Pi does not list
  gzip archives as live sessions. If a failure leaves both files, Harmony
  keeps both.
- `/harmony sessions restore` shows up to 16 recent gzip archives for
  selection. Pass the exact archive filename to restore an older one.
  Pi asks before restoring, even when automatic cleanup does not ask.
  Harmony verifies the gzip, the session header and the written bytes. It
  restores the original filename and ID without replacing an existing session,
  and only removes
  the gzip after the JSONL is saved. The inactivity window starts again.
  Pi does not open the session automatically; choose it in the session
  picker when ready. You can also inspect an archive with `gzip -dc`.
- Cleanup requires the updated Harmony launcher and Linux `flock`. Close
  Pi instances started before upgrading. Direct Pi invocations that bypass
  the launcher are not covered by the lock. Native and custom session
  directories are covered when started through the updated launcher.
  Harmony defers cleanup while another coordinated Pi writer is open. It
  does not move the current session, forks and their parents found in the
  managed directory, transcripts with reusable secondary session checkpoints,
  or data in secondary
  directories. It only touches the default private directory and its
  `archived` child. Each pass is bounded to 16 archives and 16 deletions.

## Mandatory protections

The [risk-grouped policy catalogue](permissions.md#action-catalogue)
lists all actions and defaults. The following cannot be relaxed here:

- **Low risk:** answers to Questions still require explicit submission.
- **Moderate risk:** external reads still need their opted-in root and
  exact file and recipient scope. Visual attachments cannot use saved
  grants. Secondary snapshots and proposal scopes remain restricted.
- **High risk:** checks for exact patches, Terminal actions, outbound web
  requests, cross-recipient delegation and Secret remain in force.
  Cross-profile Secret transfers, first-use SSH host trust, one-shot
  credentials and the HTTP credential lifetime retain their protections.
  Code Mode keeps the rules of each operation it invokes.

Managed `hard_deny`, `force_ask` and `no_save` rules take precedence in
every category. A preference cannot turn a denied action into an allowed
one or grant new capabilities.

## Example

Require a fresh review for each SSH listing and decline HTTP credential
retention, without changing other defaults:

```toml
version = 1

[approvals.moderate_risk]
confirm_ssh_listings = true

[approvals.high_risk]
remember_http_credentials = false
```
