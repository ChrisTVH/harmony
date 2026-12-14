# Terminal

Run local commands and exchange input and output through one Linux backend
connection. Pi exposes `harmony_exec_command` and `harmony_write_stdin`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `HARMONY_TERMINAL_MODE` | unset | Set to `isolated` to use Bubblewrap. Any other explicit value disables terminal execution. |
| `HARMONY_TERMINAL_TRUSTED` | unset | Set to `1` to enable the existing trusted mode **only when MODE is unset**. |
| `HARMONY_TERMINAL_ROOT` | unset | Absolute existing project directory other than `/`. |
| `HARMONY_TERMINAL_FILES` | `[]` | In isolated mode, JSON array of up to 16 explicitly selected project-relative text files, up to 8 MiB total. |

### Isolated mode

On merged-`/usr` Linux with `/usr/bin/bwrap`, user namespaces, and
`close_range`, opt in from the launcher:

```sh
export HARMONY_TERMINAL_MODE=isolated
export HARMONY_TERMINAL_ROOT="$PWD"
export HARMONY_TERMINAL_FILES='["README.md","docs/example.txt"]'
```

Use only files safe to disclose. Harmony rejects dotfiles, dot directories,
common credential names and key extensions, symlinks, multiply linked
files, mount crossings, and non-text files. It also requires ordinary
`read` permission for each selection. It does not detect secrets embedded
in otherwise permitted text. Omitting the list exposes no project files.

Commands see copies taken before review under `/workspace`; the project
itself is not mounted. Copied files and the root are read-only. The shell
can write to its own private `/tmp` (32 MiB), including a temporary home.
Only a small system command set and host runtime libraries are mounted.
There is no host home, network, agent socket, or inherited credential
environment. No descriptors other than private stdio and the inputs to
Bubblewrap are passed through. Setup errors never activate trusted mode.

Terminal approvals are still required. This profile is not a CPU or process
quota and does not provide a hostile multi-tenant security boundary. It
does not sandbox the Pi host, Patch, or other tools.

### Trusted mode

The root restricts the starting directory, not what a command can access.
The shell has the user's normal OS permissions, including filesystem and
network access. Children get a limited environment (PATH, HOME, LANG,
LC_ALL, TZ, and TERM for a PTY when present). This is not isolation.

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

## Foreground and background in Pi

Harmony keeps the initial wait separate from the maximum process lifetime.
The Pi start tool (`harmony_exec_command`) waits up to five seconds by default,
with an optional `waitMs` of 0–15,000 ms. It returns as soon as it has output
or the command exits. Set `background: true` to return without waiting.
If the command is still running when the call returns, Pi gives it a
background job number. The process is the same one; the reviewed
`timeoutMs` still applies from the original start. Neither polling nor
moving into the background renews it.

Pi shows a completion notice with the result state and, when available, its
exit code or signal. The notice is a chat entry for the operator, not a model
message; it does not start a new turn or consume the process's output. It waits
until the current turn is idle and requires observation permission. Changing
branches, manually selecting another model, or changing the terminal policy
closes the old connection and cancels its active jobs.

When Harmony temporarily selects a primary model for a turn and restores the
session model, its jobs keep running within their original limits. The
operator can still stop them. Only the model approved at launch can receive
terminal output; returning to that model does not renew the process lifetime.

Use `/harmony terminal stop` to select a job, or
`/harmony terminal stop 2` to stop job 2 directly. Press Tab after
`/harmony terminal stop ` to suggest active jobs you can observe in the current session.
This does not ask the model or
stop other jobs. The local `terminal.cancel` policy must allow it. A policy
requiring approval blocks the stop because this command has no approval
channel. The agent can continue to use `harmony_write_stdin` with the original session ID
for output, input, or cancellation. Empty polls in Pi can wait up to 15
seconds; calls that send input, EOF or cancel wait at most 750 ms. Pi collects
longer waits in short backend requests to keep cancellation and disconnect
cleanup responsive. Update the backend and Pi extension together.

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
and the ordered `isolation.files` list. Pi refuses the isolated profile on
backends that do not advertise it or return the exact reviewed file list.
Snapshot preparation has a separate two-second deadline. If a timed-out
filesystem operation is still stopping, another snapshot cannot start.
Monitoring and deadlines for running processes continue during preparation.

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

## Results and cleanup

Responses give the session ID, state, exit code or signal, plus output when
the policy allows observation. Poll while `more_output` is true even after
exit. Pages consume up to 8 KiB of output; the backend keeps up to 64 KiB
unread per process and reports dropped bytes. Invalid UTF-8 is replaced in
displayed output. A cancellation allowed without observation returns status only.

One connection supports eight running commands and retains up to 32
sessions, with completed entries expiring after 60 seconds. Cancellation,
timeout and normal disconnect signal the command's process group. In trusted
mode a descendant that starts a new group or session is outside this cleanup.
In isolated mode the private PID namespace and Bubblewrap's parent-death
handling also clean up descendants in separate sessions. There is no PTY resize, global
daemon or reconnect to old sessions. If Pi loses the transport, it waits up
to one second for graceful backend shutdown. A new explicit command can
open a fresh connection only after the prior backend exits; it still needs
approval. Existing sessions cannot be resumed and no command is replayed.
Inspect the effect before retrying a command whose outcome is unknown. See [Pi setup](setup.md) for launch options.
