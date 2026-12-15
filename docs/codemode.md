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

## Review one web operation

With both `HARMONY_CODEMODE=1` and `HARMONY_CODEMODE_WEB=1`, a foreground
script may declare one exact public URL or search query on its first line.
Fetch also requires `HARMONY_WEBFETCH_ENABLED=1`; search needs an enabled
provider. The active profile must permit the operation. Use an absolute
`HARMONY_BIN`; the mediated web backend starts outside the project. Replacing the backend
during review invalidates the approval.

```js
// @options: {"web":{"kind":"fetch","url":"https://example.org/"}}
const page = await webResult();
return page.split("\n").slice(0, 12).join("\n");
```

For search, use `"web":{"kind":"search","query":"public search terms"}`.
Pi presents the exact normalized URL or query, the possible search providers,
and the result recipient. Approval is required even if the policy allows the
operation. Cancel or deny before sending to make no external request.
Harmony checks JavaScript syntax before opening the review, without running it.
The operator review runs before the interpreter starts; the script deadline
does not limit time to answer. The web backend keeps its own request limits.

After the approved request, the VM receives text as untrusted evidence. It
has no callable tools, filesystem access, model calls, or raw network access.
It cannot follow a URL from the response, add a request, detach, or resume a
checkpoint. To use a URL found in a response, start a separate review.

Pi stores a withheld receipt rather than the web response or the script's
derived output. Harmony rechecks the original profile, resource, branch, and
model before delivering that output once. The declared URL or query is part
of the saved script, so it must not contain secrets. The model can still
repeat what it received in its own reply. Patch, Terminal, and other effects
are not callable from a web script.

### Approve a fixed batch

Use an array of one to three fetches or searches. Pi normalizes and checks
the entire list locally before showing it, rejects duplicate requests, then
lets the operator select or skip each item. Only the final confirmation sends
anything. Cancelling stops the current turn. An all-skipped batch sends nothing
and lets the turn continue. Search entries retain the
provider list displayed at review; a newly enabled provider cannot receive
the query through that approval.

```js
// @options: {"web":[{"kind":"fetch","url":"https://example.org/"},{"kind":"search","query":"public documentation"}]}
return (await webResults()).map(item => item.state === "completed"
  ? item.text.slice(0, 400)
  : "Skipped");
```

Selected requests run in declaration order with fresh permission checks.
Results preserve the original order and use `{state: "skipped"}` or
`{state: "completed", text}`. If a selected operation is denied or fails
after dispatch has begun, Harmony stops the remaining requests and does not
retry. Requests already sent cannot be recalled. The resulting script output
has the same one-time delivery rules as a single web request.

## Review one patch

Set `HARMONY_CODEMODE=1` and `HARMONY_CODEMODE_PATCH=1` and launch Pi with
the existing Patch opt-in and an authorized project. This pilot requires an
absolute native `HARMONY_BIN` and does not run an external formatter. The
active profile must allow the paths and the patch operation.

```js
// @options: {"patch":"*** Begin Patch\n*** Add File: note.txt\n+Reviewed text\n*** End Patch"}
;
```

The declaration holds one literal patch of at most 16 KiB. Pi shows the exact
diff and asks for permission before writing. Rust checks that the reviewed
plan still matches before applying it. The semicolon is a placeholder: no
JavaScript runs, and the patch cannot be combined with web access, a batch,
Terminal, background jobs, or checkpoints.

The model and journal receive a status only, never the generated diff or old
file contents. The declared patch text is still part of the saved tool call;
do not put secrets in it. An uncertain or partial result must be inspected
before retrying. This uses the existing trusted-workspace or dedicated-tmpfs
boundary. It adds no confinement guarantee to ordinary trusted directories.

## Review one isolated terminal command

Enable `HARMONY_CODEMODE_TERMINAL=1` alongside `HARMONY_CODEMODE=1` and the
existing isolated Terminal profile. Set `HARMONY_TERMINAL_ROOT` to the same
project as `HARMONY_READ_ROOT` and use an absolute native `HARMONY_BIN`.
Trusted Terminal mode does not qualify. The backend must advertise
`terminal_wait_without_output` so a command can finish even when the profile
forbids reading its output.

```js
// @options: {"terminal":"printf 'hello from the isolated shell\n'"}
;
```

Pi reviews the exact command, shell, selected read-only file copies, and
one-time output recipient. The backend rechecks the approval before starting
the command inside Bubblewrap. The declaration is limited to 2 KiB and the
command has a five-second process limit. The semicolon is a placeholder: no
JavaScript runs. There is no stdin, PTY, background job, reusable session,
web access, or Patch in this mode. Closing the private connection retires
the isolated process instead of transferring it to the job monitor.

Up to 4 KiB of output and the exit status can reach the approved model once
if the profile permits observation. Without that permission, Harmony waits for
completion without returning output. Pi saves only a receipt as the tool
result. The declared command itself remains in the model's saved tool call,
so do not put secrets in it. Output can be truncated or withheld; an
unconfirmed shutdown is not a reason to retry automatically.

## Approve one secondary operation

With `HARMONY_CODEMODE_DELEGATE=1`, the existing Code Mode and Secondary
opt-ins, and an eligible secondary profile, declare one literal task:

```js
// @options: {"delegate":{"kind":"agent","agent":"reader","task":"Summarize the selected note.","files":["note.txt"]}}
;
```

The agent variant uses one read-only secondary run with up to four approved
text snapshots and the selected profile's model budget. The model variant
uses `{"kind":"model","agent":"reader","task":"Summarize this supplied text."}`
inside `delegate`. It sends exactly one prompt to the model configured by that
eligible profile, with no system guidance, files, tools, or history.

Pi reviews the exact task, recipients, model budget, and any instructions
and snapshots to be shared. Approval does not override a denial by the
primary or secondary profile. Saved grants are not inherited. Harmony
rechecks the workspace, worker definition, recipient, and effective
permissions before sending and before handing the result to the original
primary model. The provider response must name the model shown at approval,
including when the launcher supplied it. A model or branch switch cancels
a pending request locally and withholds late output; this cannot retract an
approved request the provider already received. The result is untrusted and
delivered once; it is not stored
as a tool result. The literal task remains in the saved Code Mode call.

Neither variant runs JavaScript or supports a model or endpoint override,
operator questions, nested agents, filesystem writes, background execution,
reusable worker handles, retries, or replay after reopening. Cancelling
before approval stops the turn without calling the worker.

## Approve a fixed two-stage composition

Set `HARMONY_CODEMODE_COMPOSE=1` alongside the Code Mode and Secondary
delegation opt-ins. The pilot runs one analysis and one text-only synthesis
in the Pi host, not in JavaScript.

```js
// @options: {"delegate":{"kind":"compose","analysis":{"agent":"reader","task":"Review the note.","files":["note.txt"]},"synthesis":{"agent":"summarizer","task":"Summarize the approved findings."}}}
;
```

Both profiles must be eligible before the first request. The first approval
covers the analysis and its exact snapshots. Pi validates its JSON report
and then shows the exact synthesis input and recipient for a second approval.
The synthesis model has no tools or direct file access. Its input can quote
approved analysis, so declining that second review sends nothing further.

Both reports must contain just a nonempty `summary` and a `findings` array
with up to four strings. Reports over 4 KiB are rejected rather than truncated.
The two stages share a ceiling of six provider requests (including optional
snapshot-tool rounds) and 48 KiB of outgoing request bodies. The final result
can reach the original primary once; neither report is stored as tool
output. Cancelled, revoked or invalid work is not retried or replayed.

## Approve two tasks for the same temporary secondary

Set `HARMONY_CODEMODE_WORKER=1` alongside the Code Mode and Secondary
delegation opt-ins. The handle is private to one foreground call:

```js
// @options: {"delegate":{"kind":"worker","agent":"reader","task":"Analyze the selected note.","followup":"Check the conclusion.","files":["note.txt"]}}
;
```

Pi reviews each task separately. The second review shows the exact
validated prior report it would share. The same approved profile, model
route and snapshot paths are used, and Harmony verifies that the snapshot
contents are still unchanged. A worker accepts at most two snapshots, and
only as many as the selected profile can read while reserving one call per
task for the final answer. It does not forward the first round's
assistant or tool transcript. Both responses use the same bounded JSON
report schema as composition.

Only one request can be active per worker. The two turns share six
provider requests at most and a 48 KiB request-body budget. On cancellation
or scope change, the host stops local work and withholds late results.
It always closes the handle when the foreground call ends. Reopening Pi
cannot recover it, and no report or snapshot text is stored as a tool result.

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

The [parity review](codemode-parity.md) lists verified behavior and gaps.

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

## Recovery after an interrupted effect

OpenCode separates
repeatable calls from durable calls that reconnect to previously started
work. Its background job keeps the same ID and completion notice across a
supported handoff. Harmony already distinguishes a recorded job status from
a read-only continuation with a verified receipt. Keep those contracts
separate: a job ID is not a permission, a receipt is not a live connection,
and an interrupted effect is not proof that nothing happened.

| Operation | What reopening can know | Decision |
| --- | --- | --- |
| Web search or fetch | A request may have reached the provider even if its response was lost. A batch may have sent only some approved items. | Do not retry, send unsent items, or save response bodies for future delivery. If status receipts are added, report confirmed items and unknown outcomes separately. |
| Apply Patch | The write may have succeeded fully or partly before Pi received its result. A preview or a matching file does not establish what wrote it. | Recover only a confirmed status or report that the outcome is unknown. Inspection and any retry are separate operations; a new mutation needs a fresh preview and approval. |
| Isolated Terminal | The supervisor and its process belong to the private connection. A recorded session identifier does not keep that connection alive. | Do not reconnect by PID, preserve the process across a restart, or re-run its command. Keep the current foreground, connection-scoped behavior. |
| Other effects, including delegation and model requests | Dispatch may share data, consume resources, or create independent work. | Evaluate each operation under the effective branch authority before adding it. Do not pass effect approval through a general checkpoint. |

### Inspect a saved Patch status

To enable the pilot, set `HARMONY_CODEMODE_PATCH_STATUS=1` alongside the
existing Code Mode and Patch opt-ins. It requires a saved Pi session in a
private directory (0700). After reopening, use
`/harmony codemode patch-status` to show up to 16 receipts from the current
branch. This is an operator command; it does not invoke a tool or contact a
model.

After approval and before dispatch, Harmony durably records an intent. If
that record cannot be verified, the pilot does not start the write. It records
a final status only after Rust reports **applied**, **stale**, or **partial
write**. An intent without a verified final receipt is **outcome unknown**,
even if the write did not start or actually finished. When the live result
is confirmed but the receipt cannot be verified, Pi warns separately.
Inspect the workspace
before requesting a fresh preview and approval; reopening never repeats a
mutation.

The receipt contains only an opaque ID, scope digest, and status. No patch
text, diff, paths, or approval token are copied into it. The original
proposal is still part of Pi's normal tool-call history. The command checks
the saved journal, active branch, project, profile, and physical model
recipient before showing status. Web and Terminal do not use this pilot.

The comparison is based on the OpenCode checkout at d98c6c183c, notably
packages/core/src/codemode/job.ts and packages/core/src/codemode/tool.ts.
Lexical REPL cells still restore only idle checkpoints, and data cells
retain explicit JSON values.
