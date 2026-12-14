# Terminal

Run local commands and exchange input and output through one Linux backend
connection. Pi exposes `harmony_exec_command` and `harmony_write_stdin`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `HARMONY_TERMINAL_TRUSTED` | unset | Set to `1` to enable execution in a trusted workspace. |
| `HARMONY_TERMINAL_ROOT` | unset | Absolute existing project directory other than `/`. |

> [!WARNING]
> The root restricts the starting directory, not what a command can access.
> The shell has the user's normal OS permissions, including filesystem and
> network access. Children get a limited environment (PATH, HOME, LANG,
> LC_ALL, TZ, and TERM for a PTY when present); this is not isolation.

## `terminal.exec_command`

Start one command. Direct clients must obtain operator consent themselves.
Pi instead uses the prepared operations below.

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

## Review operations

| Operation | Input | Behavior |
| --- | --- | --- |
| `terminal.prepare` | Same fields as `terminal.exec_command` | Pin the starting directory. Return the exact `command`, `cwd`, `shell`, `tty`, `timeout_ms` and review `ticket` without starting a command. |
| `terminal.exec_prepared` | `ticket` | Consume one review and run the command using the pinned directory. Reject it if the directory identity changed. |
| `terminal.discard_prepared` | `ticket` | Release the review without executing. |

A connection holds at most eight pending tickets. They have no countdown
and are lost at disconnect. They are not credentials. Pi shows the command
and work directory for exact review and uses the prepared route only after
approval.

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

## Results and cleanup

Responses give the session ID, state, exit code or signal, plus output when
the policy allows observation. Poll while `more_output` is true even after
exit. Pages consume up to 8 KiB of output; the backend keeps up to 64 KiB
unread per process and reports dropped bytes. Invalid UTF-8 is replaced in
displayed output. A cancellation allowed without observation returns status only.

One connection supports eight running commands and retains up to 32
sessions, with completed entries expiring after 60 seconds. Cancellation,
timeout and normal disconnect signal the command's process group. A process
that starts a new group or session is outside this cleanup. Abrupt backend
death is not equivalent to clean shutdown. There is no PTY resize, global
daemon or reconnect to old sessions. If Pi loses the transport, it waits up
to one second for graceful backend shutdown. A new explicit command can
open a fresh connection only after the prior backend exits; it still needs
approval. Existing sessions cannot be resumed and no command is replayed.
Inspect the effect before retrying a command whose outcome is unknown. See [Pi setup](setup.md) for launch options.
