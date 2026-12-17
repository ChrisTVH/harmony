# Terminal

Run local commands and exchange input and output through one Linux backend
connection. Pi exposes `harmony_exec_command` and `harmony_write_stdin`.

See [Terminal in Pi](../../user/guides/terminal-guide.md) for launcher settings and isolation.

## `terminal.exec_command`

Start one command. Direct clients must obtain operator consent themselves.
Pi instead uses the prepared operations below. A named profile can permit an
isolated command, which still requires exact operator approval. It cannot
enable trusted mode. Pi checks the isolated ticket before and after review.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `command` | string | yes | — | Nonblank shell command, up to 8,192 UTF-8 bytes, no NUL. |
| `shell` | string | no | `"sh"` | `sh` or `bash`. Pi defaults to Bash; the Bash route skips startup scripts. |
| `workdir` | string | no | terminal root | Relative to the root or an absolute path inside it. Pi first resolves relative paths from its working directory. Links and mount crossings below the root are rejected. |
| `tty` | boolean | no | `false` | Use an 80×24 PTY instead of pipes. |
| `wait_ms` | integer | no | `100` | Time to collect the initial result, 0–1,000 ms. The command continues if the window ends. |
| `timeout_ms` | integer | no | `120000` | Command lifetime, 1–600,000 ms, independent of polling. |

```jsonl
{"id":"start","version":1,"operation":"terminal.exec_command","params":{"command":"printf 'Hello from Harmony\\n'"}}
```

Isolated `terminal.prepare` also accepts an optional `scratch_inputs`
array of `{path, text}` objects (up to four, 8 KiB total). The path is
relative to the import directory, never interpreted as a host path.
Files appear read-only under `/tmp/harmony/inputs/` and are dropped with
the command's private scratch. The review returns their relative paths,
byte sizes and SHA-256 digests in `isolation.imports`, never their content.
Scratch imports force command review in Pi, even in permissive mode.
`terminal.exec_command` rejects scratch inputs; use the prepared ticket
after the operator approves the command and its imports.

To opt into stdout capture, set `capture_stdout: true` on
`terminal.prepare`. This requires the isolated pipe profile and
`timeout_ms` no greater than 10,000. The review returns
`isolation.stdout_capture: true` and requires exact approval. Captured
stdout is separate from the normal mixed output pages; keeping a
capture does not change their cursors.

## Review operations

| Operation | Input | Behavior |
| --- | --- | --- |
| `terminal.prepare` | Same fields as `terminal.exec_command` | Pin the starting directory. Return the exact `command`, `cwd`, `shell`, `tty`, `timeout_ms` and review `ticket` without starting a command. |
| `terminal.check_prepared` | `ticket` | Check the current policy and pinned workspace for a pending review without consuming it or running the command. |
| `terminal.exec_prepared` | `ticket` | Consume one review and run the command using the pinned directory. Reject it if the directory identity changed. |
| `terminal.discard_prepared` | `ticket` | Release the review without executing. |

A connection holds at most eight pending tickets. They have no countdown
and are lost at disconnect. They are not credentials. Pi shows the command
and work directory for exact review and uses the prepared route only after
approval. Isolated reviews include `isolation.mode = "bubblewrap-v1"`
and the ordered `isolation.files` list. Newer backends also return
`isolation.scratch = {"path":"/tmp/harmony","tmpfs_bytes":33554432}`.
The byte limit is for the command's private `/tmp`, not the host mount.
Older backends may omit this informational field. Pi refuses the isolated profile on
backends that do not advertise it or return the exact reviewed file list.
Workspace preparation, checking a pending ticket and final verification each
have a two-second deadline. A timed-out filesystem check blocks another check
until its worker stops, but does not interrupt monitoring of running commands.
Checking a ticket does not consume it. Starting a reviewed command does,
even if final verification fails.

The review names the physical model that receives the output. Terminal
output is delivered once to that recipient and is not stored in reusable
tool history. Manually selecting another model retires the connection and its
session IDs. Older raw terminal results are withheld from model replay;
existing session files are not rewritten. Commands and submitted input are still tool arguments in the
conversation; do not put confidential values in them.

## `terminal.write_stdin`

Send input, poll, close pipe input or cancel.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `session_id` | string | yes | — | ID from a start on the current connection. |
| `chars` | string | no | `""` | Up to 4,096 UTF-8 bytes. An empty send polls. Include a newline for programs expecting a line. |
| `action` | string | no | `"send"` | `send`, `eof` for pipe input, or `cancel`. EOF and cancel take no text; EOF is not supported on a PTY. |
| `wait_ms` | integer | no | `100` | Output collection window, 0–1,000 ms. |

Nonempty input and EOF require approval in Pi. Do not resend input when the
result reports `bytes_accepted` for it: Harmony retains any unwritten suffix.
The result distinguishes `bytes_written`, `pending_input_bytes` and
`discarded_input_bytes`. With `input_status: "would_block"`, poll before
sending new bytes; EOF waits for accepted input to drain.

## Status and operator stop

`terminal.status` checks `terminal.observe` and returns only the session ID,
state, exit code and signal. It does not advance the output cursor.
`terminal.stop` checks `terminal.cancel` and returns only the session ID and
redacted state. It neither requires observation permission nor drains output.
Both take only `session_id` and are scoped to the active backend connection.

## One-shot stdout capture

`terminal.take_stdout` takes `session_id` and requires
`terminal.observe` on that ID. For an explicitly prepared capture it
returns `pending` while the command runs. After termination, it consumes
the capture and returns `ready` with `text` only for complete UTF-8
stdout (no NUL, at most 8 KiB) from a successful exit. Other outcomes are
`unavailable`, `unsuccessful`, `oversized`, `incomplete` or `invalid_text`;
none includes captured bytes. A repeat cannot recover consumed output.
Pi can save a ready capture solely to the reviewed, new scratch path.

## Results and cleanup

Responses give the session ID, state, exit code or signal, plus output when
the policy allows observation. Poll while `more_output` is true even after
exit. A partial UTF-8 character alone does not set this flag; poll a running
command after waiting for more bytes or completion. Pages consume up to
8 KiB of output; the backend keeps up to 64 KiB unread per process and
reports dropped bytes. Invalid UTF-8 is replaced in
displayed output. A cancellation allowed without observation returns status only.

One connection supports eight running commands and retains up to 32
sessions, with completed entries expiring after 60 seconds. When all 32 slots
are occupied, stopping another command will not release a slot immediately.
Cancellation, timeout and disconnect signal the command's process group. In trusted
mode a descendant that starts a new group or session is outside this cleanup.
In isolated mode the private PID namespace and Bubblewrap's parent-death
handling also clean up descendants in separate sessions. There is no PTY resize, global
daemon or reconnect to old sessions. If Pi loses the transport, it waits up
to one second for graceful backend shutdown. A new explicit command can
open a fresh connection only after the prior backend exits; it still needs
approval. Existing sessions cannot be resumed and no command is replayed.
Inspect the effect before retrying a command whose outcome is unknown. See [Pi setup](../../user/guides/setup.md) for launch options.

## External copies

Unlike an ordinary session, `external.terminal_run` returns one final result
without a session ID. When observation is permitted, `more_output` or a
nonzero `dropped_bytes` indicates truncation. There is no next page.
If the supervisor loses the reply after accepting a start, the external
operation reports `external_result_unknown` rather than a pre-start rejection.
Stop the turn and do not retry automatically.
