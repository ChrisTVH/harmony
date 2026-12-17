# Code Mode

Harmony can compose policy-allowed reads without a separate model turn for
each tool call. The `harmony_execute` tool uses the same QuickJS worker as Pi
with a restricted tool catalogue. The ordinary Pi `codemode` tool remains
excluded by the Harmony launcher.

## Launch Code Mode

The Harmony launcher enables Code Mode and all its modes by default in an
authorized Linux project. It finds the read root in a Git worktree. Use
`HARMONY_CODEMODE=0 pi` to disable Code Mode for a launch, or set an individual
`HARMONY_CODEMODE_*` setting to `0` to disable that mode. If you load the
package without the launcher, set the flags shown in this guide explicitly.

The launcher does not configure Web providers, a trusted Patch root, an isolated
Terminal profile, or secondary models for you. Each mediated effect still
requires the existing tool configuration and current policy. Eligible Web,
Patch and isolated Terminal effects follow the selected [approval mode](../reference/preferences.md),
while mandatory reviews and delegation still require operator consent.
Saved approvals do not carry into Code Mode.

`api(name)` and `describeTool(name)` return signature text, not evidence.
Once you have the signature, call the tool through `tools` and return its result:

```js
const page = await tools.harmony_script_read({ path: "README.md" });
return page;
```

Use `harmony_script_list` to list a directory and `harmony_find` to search by
filename. Top-level `harmony_read` and `harmony_ls` are not callable inside
scripts. If an independent call might fail, use `Promise.allSettled` so the
successful results are still available. The catalogue is scoped by policy;
syntax checks do not apply patches. A read that requires review must use the
ordinary top-level interaction, not a script.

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

For a search, declare `"web":{"kind":"search","query":"public search terms"}`.
Pi validates script syntax before asking you to approve the normalized
destination or query, providers, and recipient. Review has no countdown;
the request has its own deadline. Cancelling before confirmation sends nothing.

The VM gets untrusted text, not tools, filesystem or network access.
It cannot follow links, add requests, detach or checkpoint. Approve a new
request to follow a link. The result goes to the reviewed model once and
is not saved as tool output, but the script arguments and a model's own
reply can remain in history. Do not put secrets in the URL or query.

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

Declare at most 16 KiB of patch text. Pi shows the exact diff and requires
approval; Rust rechecks the plan before writing. The semicolon runs no code.
This mode cannot be combined with other effects, jobs, or checkpoints.

Pi returns and saves status only, but the literal patch remains in the
tool call. Inspect partial or uncertain results before any retry. See
[Patch boundaries](../../developer/reference/patch.md#optional-confinement-on-a-dedicated-tmpfs):
ordinary trusted workspaces gain no new filesystem confinement.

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

Pi reviews the command, shell, selected read-only copies and output
recipient. The declaration is capped at 2 KiB and the process at five
seconds. The semicolon runs no code. There is no stdin, PTY, background job,
reusable session, or other effect. Closing the connection ends the process.

Up to 4 KiB of output and the exit status reach the approved model once if
observation is allowed. Otherwise Harmony waits without returning output.
Pi saves only a receipt as the result, but the literal command remains
in history. Do not send secrets or retry automatically after an uncertain stop.

## Approve one secondary operation

With `HARMONY_CODEMODE_DELEGATE=1`, the existing Code Mode and Secondary
opt-ins, and an eligible secondary profile, declare one literal task:

```js
// @options: {"delegate":{"kind":"agent","agent":"reader","task":"Summarize the selected note.","files":["note.txt"]}}
;
```

In approved secondary jobs, an omitted model or thinking level uses the
active primary value on the already configured, compatible secondary
route. The worker keeps those effective settings for the run. No primary
credentials or permissions are inherited from this model selection.

The agent variant uses one read-only secondary run with up to four approved
text snapshots and the selected profile's model budget. The model variant
uses `{"kind":"model","agent":"reader","task":"Summarize this supplied text."}`
inside `delegate`. It sends exactly one prompt to the model configured by that
eligible profile, with no system guidance, files, tools, or history.

Pi reviews the exact task, recipients, budget and any disclosed instructions
or snapshots. Harmony rechecks policy and scope before sending and delivering;
the response must identify the approved model. Changing branch or model
cancels local work and withholds late results, but cannot recall a sent request.

These foreground modes do not run JavaScript, inherit grants or history,
ask questions, launch agents, write files, override the endpoint or retry.
The literal task stays in history. Only the original primary can receive
the untrusted output once; Pi does not save it as a tool result.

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

Each report must contain only a nonempty `summary` and a `findings` array
of up to four strings, within 4 KiB total. The stages share six model
requests and 48 KiB of outgoing bodies. Only the final report is delivered,
once; neither report is saved as a tool result. No retries or replay.

## Approve two tasks for the same temporary secondary

Set `HARMONY_CODEMODE_WORKER=1` alongside the Code Mode and Secondary
delegation opt-ins. The handle is private to one foreground call:

```js
// @options: {"delegate":{"kind":"worker","agent":"reader","task":"Analyze the selected note.","followup":"Check the conclusion.","files":["note.txt"]}}
;
```

Pi approves each task separately and previews the exact prior report in
the second review. The profile, recipient and snapshot contents must stay
unchanged. The worker accepts up to two snapshots, or fewer when the
profile needs to reserve its last call for the answer. Earlier assistant
and tool messages are not sent. Report shape and combined budgets match
composition. One request runs at a time; the handle closes at the end and
cannot be recovered after reopening Pi.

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

Saved sessions can recover job ID and status, not output or a running
interpreter. Harmony records an intent before issuing a background receipt;
`journaled: false` means the job is available only in memory.

Reopen the same session, branch, workspace and model. Use
`/harmony codemode jobs` or `harmony_code_job` to inspect a status.
A missing final status is `interrupted`; recovery does not start another
turn or repeat any operation. Use one Pi writer per primary journal.
An unverifiable journal is reported separately from an empty list.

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
Archiving a Harmony-managed session preserves its auxiliary lexical snapshots
and continuation checkpoints for restoration. Permanent deletion or archive
purge through Harmony cleans up those files for the exact original session.
Manual removal outside Harmony does not run that cleanup.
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

Harmony restores the frame, verifies the original scope and records a claim
before the status call. It reuses a sealed result but does not retry a claim
without a confirmed result. Pure computation after the yield may run again
if its final output was not saved.

The journal contains references, not the snapshot. Private checkpoint
files are authenticated, not encrypted; at most 16 recent checkpoint
directories are kept per session. This mode does not reattach to a process.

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

Pi replays JavaScript against its original clock, random seed, VM fingerprint
and receipts; it does not replay confirmed backend calls. Each new dispatch
has a durable claim. Missing confirmation is never retried.

Syntax checks and bounded discovery can run outside Pi and return `waiting`
until their sealed receipt is ready. The detached worker uses the absolute
`HARMONY_BIN`, outside the project, without loading project configuration,
credentials or saved approvals. Rust verifies the workspace identity.
Before returning a discovery receipt, Harmony rechecks current access and
the source revision where required. It withholds stale evidence instead of
rerunning the search. An expired worker lease without a receipt becomes
`indeterminate`. This does not reconnect Terminal, web, writes, or ordinary
background jobs.

## Recovery after an interrupted effect

An interrupted request may already have written files, sent data, or
consumed quota. Do not replay it automatically. Inspect Patch state;
a disconnected Terminal is not recoverable by PID. Web and model requests
do not reconnect.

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
