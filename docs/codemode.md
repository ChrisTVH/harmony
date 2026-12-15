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

## Resume a suspended interpreter (experimental)

Enable this pilot with `HARMONY_CODEMODE=1 HARMONY_CODEMODE_CONTINUATION=1 pi`.
It is separate from the REPL and normal background scripts. A generator can
suspend at exactly one supported operation, the local backend status check:

```js
// @options: {"continuation":"start","timeout_ms":300000}
const started = Date.now();
const status = yield "harmony_status";
return [started, JSON.parse(status).ready];
```

The first invocation returns a checkpoint ID without calling the backend.
After reopening the same primary session, use the ID in the directive with an
empty statement as the script body:

```js
// @options: {"continuation":"00000000-0000-4000-8000-000000000000"}
;
```

Use `{"continuation":"list"}` with the same empty body to find unexpired IDs
on the active branch. The original deadline includes time between launches.
Renewing the opt-in does not renew the deadline.

The worker restores the suspended QuickJS frame itself, not the earlier source.
Harmony checks the current policy, model route, session ancestry and physical
workspace before starting or resuming. It writes a durable claim before calling
Pi's status tool, then seals the result before sending it into the generator.
After interruption, it can reuse a saved result without launching the tool
again. If a claim exists but its result was never confirmed, the run is
indeterminate and Harmony will not retry that operation. Final output is cached
after completion. Pure computation after the yield can run again if its final
output was not yet committed.

The session journal holds just the ID, scope, deadline and checkpoint digest.
Snapshots and receipts live in private authenticated files; they are not
encrypted. Up to 16 recent checkpoint directories are kept per session.
Starting a continuation cleans directories older than the maximum deadline
plus a grace period. Records are published atomically without overwriting
another result. Generator mode does not attach to a live
backend process. Use the async mode below for the detachable syntax operation.

### Resume normal asynchronous JavaScript

The same opt-in also supports a normal async function body:

```js
// @options: {"continuation":"async","timeout_ms":300000}
const first = await tools.harmony_status({});
const second = await tools.harmony_status({});
return [JSON.parse(first).ready, JSON.parse(second).ready];
```

The first call saves the program without dispatching a tool. Resume with the
same checkpoint ID and a lone semicolon. Each resume dispatches at most one
new operation and returns `checkpointed` if the script reaches another
`await`. The catalogue can include `harmony_status` and
`harmony_check_patch_syntax`, `harmony_find`, `harmony_script_list`, and
`harmony_grep`, according to the active profile. Discovery tools require an
explicit workspace root. Find and List return at most 16 visible paths or
entries and never read file contents. Directory traversal in Find and Grep
excludes hidden paths. Resumable Grep returns at most eight UTF-8 matches with
up to one line of context on each side. Each script allows up to eight calls,
one outstanding call at a time. A parallel batch is rejected before dispatch.

Unlike the generator pilot, this mode reconstructs the interpreter with
Pi's deterministic replay API. Pure JavaScript runs again against the original
clock, random seed, VM fingerprint and ordered receipts; confirmed backend
calls do not run again. Each new dispatch is claimed durably first. A claim
without a confirmed receipt is never retried by Harmony. An unexpired
checkpoint still requires the same session, scope and current tool permissions.

A syntax call is authorized through Pi's normal tool hooks, then runs once in
a short-lived worker outside Pi. It accepts only bounded patch text and invokes
Rust's syntax parser, not preview or apply. Pi returns `waiting` while the
sealed receipt is pending. Reopening the same session and resuming the checkpoint
can retrieve the original result even when Pi exited before the worker finished.

The Bun worker starts outside the project without loading project runtime or
environment configuration. It uses the absolute `HARMONY_BIN` supplied by the
Harmony launcher and does not inherit credentials or saved approvals.
An invalid patch rejects the script's await, including after reopening Pi.
Detached discovery also starts the backend outside the project. Rust verifies
the authorized root and working directory identities before opening paths
relative to the verified directory descriptor. The worker can finish a
previously authorized parse after Pi closes, but displaying its output still
requires current authorization. A missing receipt after the worker lease
expires becomes `indeterminate`. No terminal, network, writes or ordinary
background scripts are reconnectable through this path.

## OpenCode parity

This implements the portable one-shot path: a confined interpreter, typed
tool discovery, composition and parallel read-only execution, and a
separate policy check at each underlying operation. The catalogue does not
expose shell, writes, attached images, provider calls, delegation, or a
network global. An authorization change or a branch/model switch stops
the current script. The script VM's state is not carried across calls.

Foreground-to-background handoff works in a running Pi instance, and status
survives a restart. Continuations restore a generator or replay an async
script without repeating confirmed operations. Async syntax checks can outlive
Pi and be rejoined by receipt, as can limited workspace searches and directory
pages. Call `tools.harmony_script_list({path: "docs", limit: 16})` and pass
the returned `next_after` as `after` for the next page. A saved page keeps its original order and cursor. If a saved entry is no
longer accessible, Harmony withholds the page instead of recomputing it. This
mode never prompts for approval or uses saved grants; a page requiring
approval must be requested as a separate, ordinary List call.

Discovery receipts are stored privately. Harmony rechecks the directory,
original names and current Read and Discover rules before replay and again
before delivery; it does not run the original search or list again. For Grep,
the receipt also binds every returned excerpt to its source's filesystem
identity, size and modification metadata. Grep budgets the complete capture,
including source evidence, before sending it. If the file changes, the saved
excerpts are withheld rather than searching again. These checks open the
authorized source for metadata but do not reread its text. The exact model route receives the
output once, and Pi's journal stores only a withheld receipt. This does not
prevent a model from repeating a name in its own response.

General handoff for other backend jobs, permission-mediated network and
writes, and agent/model orchestration remain
pending. Lexical REPL cells still restore only idle checkpoints, and data
cells retain explicit JSON values.
