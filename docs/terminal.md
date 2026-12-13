# Terminal reference

Harmony runs local commands on Linux within a single JSONL connection.
The Pi adapter exposes `harmony_exec_command` and `harmony_write_stdin`.
The backend starts no command without `HARMONY_TERMINAL_TRUSTED=1` and
`HARMONY_TERMINAL_ROOT` set to an existing absolute project directory other
than `/`. Pi also asks for approval before starting commands, sending nonempty
input or closing stdin. Direct JSONL clients are responsible for operator
approval.

> [!WARNING]
> This is for trusted local work, not a sandbox. The path check only restricts
> the starting directory. Commands have the OS permissions of the user running
> Harmony; they can access files outside the project and use the network. Command
> children inherit only PATH, HOME, LANG, LC_ALL and TZ when present, plus TERM
> for PTY mode. This does not restrict what they can read from disk.

## `terminal.exec_command`

Start a command once and return its state and session ID.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `command` | string | yes | — | Nonblank shell command passed to `/bin/sh -c`; at most 8192 UTF-8 bytes and no NUL. |
| `workdir` | string | no | Workspace root | Relative to the trusted root or an absolute directory within it, after resolving links. Pi resolves paths relative to its current directory first. |
| `tty` | boolean | no | `false` | Use a real 80×24 PTY instead of writable pipes. |
| `wait_ms` | integer | no | `100` | Initial output collection window, 0–1000 milliseconds. Expiry does not stop the command. |
| `timeout_ms` | integer | no | `120000` | Process lifetime, 1–600000 milliseconds. Runs independently of polling. |

```json
{"id":"start","version":1,"operation":"terminal.exec_command","params":{"command":"IFS= read -r line; printf 'Received: %s\\n' \"$line\"","wait_ms":100}}
```

## `terminal.write_stdin`

Send input or retrieve the next output from an existing session. Use the
`session_id` returned by the start response on the same connection.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `session_id` | string | yes | — | ID from the start response. |
| `chars` | string | no | `""` | Up to 4096 UTF-8 bytes. Empty input polls without writing. Include a newline when the process expects a line. |
| `action` | string | no | `"send"` | `"send"`, `"eof"` (close pipe input, not valid for PTYs), or `"cancel"` (stop the command). EOF and cancellation require empty input. |
| `wait_ms` | integer | no | `100` | Output collection window, 0–1000 milliseconds. |

```json
{"id":"send","version":1,"operation":"terminal.write_stdin","params":{"session_id":"<session_id from start>","chars":"hello\n"}}
```

## Results and lifecycle

Both operations return `session_id`, `state` (`running`, `exited`,
`timed_out` or `cancelled`), `exit_code` and `signal` (nullable),
`output`, `more_output`, `dropped_bytes`, `bytes_written` and
`input_status` (`none`, `sent`, `partial`, `would_block` or `closed`).
On partial input, only the reported UTF-8 byte prefix was written: do not
resend the whole input. Use short inputs for interactive PTYs.

Each response consumes up to 8 KiB of combined output. Poll again while
`more_output` is true even if the process has exited. Output is text with
lossy replacement for invalid UTF-8. The supervisor keeps up to 64 KiB of
unread output per process and reports overwritten bytes. JSONL request IDs
for these operations are limited to 256 UTF-8 bytes so responses fit.

At most eight commands run at once, and at most 32 results or running sessions
are retained. Finished sessions expire after 60 seconds. Cancellation, a
command deadline, or connection EOF stops its process group; remaining members
of the group are also stopped when the shell exits. A process that creates
its own group or session is outside that cleanup guarantee. There is no resize,
global daemon, or reconnect after client exit. A transport failure after send
can leave the command outcome unknown; inspect before retrying.

## Run in Pi

From the project you want to authorize:

```sh
HARMONY_TERMINAL_TRUSTED=1 HARMONY_TERMINAL_ROOT="$PWD" \
  HARMONY_BIN=/absolute/path/to/harmony pi --exclude-tools bash,powershell
```

This assumes the Harmony Pi package is loaded. To try it side by side, omit
`--exclude-tools`. Pi's tool selection is not an OS permission boundary.
