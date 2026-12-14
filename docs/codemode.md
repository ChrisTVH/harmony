# Code Mode

Harmony can compose policy-allowed reads without a separate model turn for
each tool call. The `harmony_execute` tool uses the same QuickJS worker as Pi
with a restricted tool catalogue. The ordinary Pi `codemode` tool remains
excluded by the Harmony launcher.

## Enable for one launch

Run `HARMONY_CODEMODE=1 pi` from the authorized project on Linux. The existing
Harmony profile and an explicitly configured read root are required; the
Harmony launcher supplies both by default when started in a Git worktree.
No policy rule is added by enabling Code Mode. Script operations never inherit
launcher-provided saved approvals.

Inside a script, use `api()` or `describeTool(name)` for the exact available
signatures. `Promise.all` composes independent calls; return only the result
needed by the primary. The catalogue can include `harmony_script_read`,
`harmony_script_list`, `harmony_find`, `harmony_grep`, `harmony_status`, and
`harmony_check_patch_syntax`, subject to the active policy. A parser check
does not apply a patch. A file that requires approval must be read through
the ordinary top-level interaction, not from a script.

## Run in the foreground or background

The first line may be a Pi `// @options:` JSON directive:

```js
// @options: {"timeout": 1000, "timeout_ms": 30000}
return await tools.harmony_status({});
```

- `timeout` controls the foreground wait in milliseconds (default and maximum 120,000).
  On expiry, the live job continues in the background.
- `background: true` returns a job ID without waiting for the script to finish.
- `timeout_ms` is the hard script deadline (default 180,000 ms, maximum 300,000).
  It includes the Pi worker admission wait. It still applies in the background.
- A script permits up to 16 nested calls and 32 KiB of source. The displayed output
  budget defaults to 2,000 UTF-8 bytes and cannot exceed 4,000. The legacy
  option name `max_output_tokens` maps conservatively to this byte budget.
  Over-limit output is truncated in memory; images are dropped and no
  temporary output files are written.

Use `/harmony codemode jobs` to list jobs and
`/harmony codemode stop <job-id>` to cancel one. A completion notice goes to the
originating session with status and ID only. The primary can retrieve the
result once with `harmony_code_job`; do not poll or start the script again.
Detached results are text only and held in memory for at most five minutes.
Normal tool history can retain the script and any result the primary retrieves;
neither is private storage.

Changing session, tree or model cancels and clears live jobs. The read-only broker invokes
Harmony's own registered operations and backend resource policy after
the Pi turn ends. Foreground calls go through Pi's nested hooks, which
are not available once the execution detaches. Use Harmony's backend rules
for restrictions that must hold in both phases.

## Recover job status after restarting Pi

In a saved session, Harmony syncs a status checkpoint before returning a
background receipt and records the final state when the job settles. Checkpoints
contain only the job ID, state and a scope digest. They contain no script,
snapshot, credential, or report. If Pi cannot verify the journal or has been
started without session persistence, the job stays usable in memory and its
receipt reports `journaled: false`.

Reopen the same Pi session, branch, workspace and model to see recorded jobs
with `/harmony codemode jobs` or query one by ID with `harmony_code_job`.
A job without a confirmed final state appears as `interrupted`. Recovered
status never triggers a new turn, restores output, or resumes the interpreter.
Run a new assignment explicitly if you still need it. Use one Pi writer per
primary journal; Harmony rejects a stale or unverified view instead of using
it to recover a job. An unverifiable journal is reported separately from
an empty job list. Disk reads and syncs yield the Pi event loop; journal
verification still compares the bounded on-disk and in-memory sessions.

## Persist JSON between REPL cells

Start Pi with both `HARMONY_CODEMODE=1` and `HARMONY_CODEMODE_REPL=1`. Mark
each participating script with `// @options: {"repl": true}` and use
`store("key", value)` and `load("key")` for JSON data. These foreground
cells have no Harmony tools and at most ten seconds of VM time. They never
restore an earlier program or call.

Successful state changes are recorded in the active Pi journal. The immediate
session directory must be owned by the operator with mode `0700`, with
trusted, non-symlink ancestors. This also applies to a custom `--session-dir`.
Only the
current branch ancestry, physical workspace, launcher policy and model route
can see that state after reopening. A sibling branch does not see changes
recorded only on another branch. At most 32 keys and 16 KiB of JSON are kept
in one snapshot. Do not put secrets in this state; it is part of the session
file. Closing or cancelling before the checkpoint leaves the previous state.
A checkpoint already appended before interruption is not rolled back. Both
REPL modes check the projected journal size before appending; if durability
cannot be verified after append, reopen and check the state before retrying.
A scope change before delivery withholds the cell output.

## Restore lexical state without replay

With the same two opt-ins, use `repl: "lexical"` for a synchronous global
JavaScript cell. The last expression gets a bounded preview: primitives and
small array slices are shown, while objects, proxies and accessors are
represented by labels. Rendering does not run getters or decide whether a
successful cell is saved. Use normal JavaScript
declaration rules; reassign an existing `let` and do not redeclare a lexical
name. Lexical and JSON cells are independent, and neither has access to the
tool catalogue, local files, network, or model calls.

First cell:

```js
// @options: {"repl":"lexical"}
let count = 0;
const next = () => ++count;
next();
```

Later cell in the same branch and scope, including after reopening Pi:

```js
// @options: {"repl":"lexical"}
next();
```

Harmony saves the idle QuickJS heap, including lexical bindings and closures.
It restores that heap in an isolated worker without evaluating previous
cells. A failed or interrupted evaluation does not publish a new checkpoint.
It does not checkpoint an executing VM, support promises, or allow background
execution in this mode.

Only the checkpoint reference is added to the session journal. The underlying
authenticated snapshots are private files under Harmony's Pi state directory,
limited to 512 KiB encoded per checkpoint and 128 per saved session. The
workspace, launcher rules, model route and branch determine which reference
can be restored. Cell source and printed output still enter ordinary Pi
history; this is not a private delivery channel. Do not put secrets in either
REPL; snapshots are not encrypted.
A different engine build or a modified checkpoint fails closed. Start a
fresh session or return to a branch before the old checkpoint in that case.

## OpenCode parity

This implements the portable one-shot path: a confined interpreter, typed
tool discovery, composition and parallel read-only execution, and a
separate policy check at each underlying operation. The catalogue does not
expose shell, writes, attached images, provider calls, delegation, or a
network global. An authorization change or a branch/model switch stops
the current script. The script VM's state is not carried across calls.

Foreground-to-background handoff works in a running Pi instance, and status
survives a restart. Resuming an interrupted interpreter as OpenCode does needs
a checkpointable runner that can reconnect to prior operations without
repeating them. Lexical cells restore only idle VM checkpoints, and data cells
retain explicit JSON values. Resumable interpreter handoff, permission-mediated
network and write operations, and agent/model orchestration are still pending.
