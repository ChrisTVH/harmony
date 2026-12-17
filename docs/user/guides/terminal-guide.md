# Run commands in Pi

Enable one Terminal profile in the trusted launcher, then ask Pi to run a
command. When review is required, it covers the exact command and its output
recipient. The [approval mode](../reference/preferences.md) can skip routine
reviews only for eligible isolated commands. Named Harmony profiles permit only isolated Terminal.

- [Choose a profile](#choose-a-profile)
- [Foreground and background](#foreground-and-background-in-pi)
- [Output and history](#output-and-history)


Use `harmony_terminal_status` for the state, exit code, or exit signal of an
existing job. It does not consume output and can accompany workspace reads.
Use `harmony_write_stdin` to collect output, send input, or cancel. Both retain
the terminal's existing permission and session checks.

## Choose a profile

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
export HARMONY_TERMINAL_FILES='["README.md"]'
```

Use only files safe to disclose. Harmony rejects dotfiles, dot directories,
common credential names and key extensions, symlinks, multiply linked
files, mount crossings, and non-text files. It also requires ordinary
`read` permission for each selection. It does not detect secrets embedded
in otherwise permitted text. Omitting the list exposes no project files.

Commands see copies taken before review under `/workspace`; the project
itself is not mounted. Copied files and the root are read-only. The shell
can write to `/tmp/harmony/` (`TMPDIR`) without a separate write approval
after the command is authorized. That folder and the temporary home share
the private, memory-backed 32 MiB `/tmp`. It can fill up: remove unneeded
files and do not assume that artifacts will survive the command. Each
command starts with a fresh area and teardown discards it on success,
failure or cancellation. This is not the host's `/tmp/harmony/`. To pass text from the primary
Pi agent's `harmony_scratch` area, set `scratchInputs` to the exact file
paths (up to four, 8 KiB total). One command review lists the imports.
For example, selecting `/tmp/harmony/tests/data.txt` makes a read-only
copy available at `/tmp/harmony/inputs/tests/data.txt`. A changed or
removed input invalidates the review. The command cannot mount the host
scratch root, and files it creates are not automatically returned to Pi.

To keep a small text artifact, have the command emit it on stdout (for
example, `cat "$TMPDIR/report.json"`) and set `scratchOutput` to a new
virtual path such as `/tmp/harmony/results/report.json`. The command
review shows that destination. Pi waits for a foreground pipe command
with a timeout of at most ten seconds. It saves at most 8 KiB of complete
UTF-8 stdout on exit code zero, excluding stderr. An existing destination,
failed or cancelled command, truncated output or binary output does not
produce a saved file. Nothing is copied to the project automatically.

The active primary can inspect virtual scratch files without another
approval. Use a standalone `harmony_read` call with an exact file path
and optional line offset and limit, `harmony_ls` for a directory page,
`harmony_find` for simple `*`, `**` and `?` patterns, or
`harmony_grep` with `literal: true` for bounded text matches. Each call
must explicitly target `/tmp/harmony` or a path below it. These calls
never read host files and keep their results out of session history.
Code Mode and secondaries cannot use the primary's scratch routes. A
direct secondary has its own [job-local temporary text](secondary.md#private-temporary-text). Use
`harmony_scratch` to write and remove files, or use
`harmony_preview_patch` and `harmony_apply_patch` with `scope: "scratch"`
and exact virtual paths. Preview returns private before/after text and a
`revision` you can pass back to reject changes made since preview. A
scratch patch applies as one operation without an extra approval. It
cannot mix workspace and scratch paths. It supports up to four patch
directives and 8 KiB of source or resulting text in total. Workspace
Patch permissions are unchanged.

Only a small system command set and host runtime libraries are mounted.
There is no host home, network, agent socket, or inherited credential
environment. No descriptors other than private stdio and the inputs to
Bubblewrap are passed through. Setup errors never activate trusted mode.

Managed and mandatory reviews are still required. This profile is not a CPU or process
quota and does not provide a hostile multi-tenant security boundary. It
does not sandbox the Pi host, Patch, or other tools.

### Trusted mode

The root restricts the starting directory, not what a command can access.
The shell has the user's normal OS permissions, including filesystem and
network access. Children get a limited environment (PATH, HOME, LANG,
LC_ALL, TZ, and TERM for a PTY when present). This is not isolation.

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

In Pi’s fullscreen TUI, click **Stop #n** above the editor for a running
job you can observe in this session. The widget shows only job numbers,
up to three at a time. In regular mode or for any additional jobs, use
`/harmony terminal stop` to select a job, or
`/harmony terminal stop 2` to stop job 2 directly. Press Tab after
`/harmony terminal stop ` to suggest active jobs you can observe in the current session.
Neither control asks the model or stops other jobs. The local
`terminal.cancel` policy must allow the stop. A policy requiring approval
blocks it because neither control opens an approval prompt. The agent can
continue to use `harmony_write_stdin` with the original session ID for output,
input, or cancellation. Empty polls in Pi can wait up to 15 seconds. Calls
that send input, EOF or cancel wait at most 750 ms. Pi collects longer waits
in short backend requests to keep cancellation and disconnect cleanup responsive. Update the backend and Pi extension together.

## Output and history

Output goes once to the approved model and is not saved as reusable tool
output. Harmony withholds legacy output on replay without rewriting old
sessions. Commands and submitted input remain in Pi history; do not include
credentials. If a connection is lost, start a fresh command only after
checking whether the old one had effects.

See [Terminal JSONL fields](../../developer/reference/terminal.md) for client integration.
