# Secondary agents

Send a specialist a plain-text prompt. From a saved primary, this creates
a child session with its own journal:

```json
{"action":"start","agent":"reader","prompt":"Summarize the packaging changes.","session_title":"Packaging review"}
```

After approving the assignment, call `wait` with the returned `job_id`.
For a follow-up, send another `start` with the same agent, a new `prompt`,
and the returned `session_id`. Harmony normally sends a bounded window of the
child's approved exchanges, never the parent's transcript or raw tool buffers.
For profiles with live Read, saved Knowledge, scoped Patch, isolated
Terminal, Skills, Web, Code Mode or MCP resource reading enabled, previous child prompts and reports stay in the local journal. A new approved prompt does not resend
them, even if a report quoted a file or record. Include any newly assigned
inputs with the new prompt.
The child keeps its original worker model and thinking level. The current
parent model is separately reviewed as the result recipient. Add
`"ephemeral": true` for a temporary assignment; unsaved primary sessions
also use temporary assignments unless you explicitly request persistence.

Enable `live_read` on a launcher profile to let direct jobs request
`harmony_read` in either saved or ephemeral sessions. Only exact paths in
`files` and permitted UTF-8 text up to 4 KiB are supported. Each disclosure
requires operator review of the recipient and exact text. Harmony pauses
the worker's 25-second execution budget during the review, but cancellation
still applies. A path declined in this job is not presented again. After
approval Harmony checks that the file's identity, bytes and authorization
still match before sending them or delivering a report.

Saved children can also read assigned Project Knowledge if the launcher
profile enables `saved_knowledge` and Project Knowledge is enabled. Include
`knowledge.read` and a matching `knowledge.revisions` entry for every
record, up to five. For plans this pins the latest document, not a separate
approved baseline. Each new prompt needs its own assignment and approval.
The records must still match their revisions; changes stop delivery.
This route cannot write records, approve plans, access personal Memory
or use Secret.

On an ephemeral direct job, the operator may also enable `harmony_ls` by
setting exact `list_directories` in the launcher profile. Harmony shows those
directories at assignment approval. Listing is nonrecursive and has a maximum
of 16 names per page. Both Read and Discover must allow the directory, its
ancestors and each returned name. Listing never reads or returns file contents.

For recursive search, opt in separately with exact `search_directories`
on the same ephemeral profile. In the assignment review, Harmony shows
the approved roots and that Grep can disclose matching lines. Find returns
up to 16 paths by glob; Grep returns up to eight matching lines (regex or
literal), without surrounding context. Each response is bounded to 4 KiB; a job can
run up to four searches.
Only Read- and Discover-allowed paths are considered; hidden entries,
unsafe links, denied subtrees and ignored files are excluded. Harmony must
be able to check the relevant `.gitignore` rules. Before passing a result
on, it checks the current permissions and ignore rules again, and Grep
also checks source revisions. Saved approvals do not count. Saved native
child sessions do not yet expose these search tools.

If the effective policy allows `patch.syntax` on `patch`, both ephemeral
and saved direct jobs may use `harmony_check_patch_syntax` to check patch
grammar. This does not open, validate or change project files.

## Scoped Code Mode

With `HARMONY_CODEMODE=1`, a direct secondary profile can opt in via
`code_mode` and the launcher policy action `code.execute` on the resource
`secondary`. Pi reviews the exact script separately, even if the rule
says Allow. One foreground JavaScript execution per assignment is
supported, with up to 4 KiB of source, five seconds of runtime and
2 KiB of script output. Primary `@options`, background jobs and stored
checkpoints are not available.

A script can make **two input calls total**, counting unsuccessful attempts
to the exposed input tools:

- `tools.harmony_read({path})` returns exact file text already approved
  through live Read in this assignment. Harmony rechecks Read permission,
  file identity, and contents.
- `tools.harmony_read_mcp_resource({server, uri})` returns the exact MCP text
  that was separately approved and shared in this assignment. It uses the
  approved in-memory copy and never contacts the MCP server.
- `tools.harmony_read_mcp_listing({server})` returns the already shared,
  filtered first-page listing for the exact server as JSON text. It does
  not contact the server or grant access to resource bodies.
- `tools.harmony_read_web_evidence({action, resource})` returns the bounded
  Web text already shared for that exact URL (`web.fetch`) or query
  (`web.search`). It does not fetch, search or open links.

These tools are absent until their respective inputs have been shared.
The script review lists the eligible inputs. Harmony rechecks their scope
and the script permission before execution and delivery, failing closed
on revocation. The script cannot request another review or open new data.
No shell, network, project writes, general MCP calls, credentials, scratch,
or subdelegation is exposed. Prior script results and snapshots are not
sent again when a child session is resumed. Web search evidence cannot be
reused if the search settings change or the provider that produced it is no
longer available.

## Scoped MCP resources

Set `mcp_resources` on a direct secondary profile to offer
`harmony_read_mcp_resource`. For example:

```json
[{ "server": "manual", "port": 38190, "uri": "docs://manual/start" }]
```

Grant `mcp.resource.read` for the exact resource `manual:docs://manual/start`
in the applicable workspace baseline and worker policy. This action is
independent of `mcp.call` and is denied by default. The operator reviews both
the exact request and the returned text, even with Allow. The child gets at
most one read and up to 4 KiB of plain text, not a live connection.

Use a **dedicated, trusted, read-only local MCP server** at
`http://127.0.0.1:<port>/mcp`, with JSON responses and no MCP session ID
(protocol version `2025-03-26`). Do not point it at a privileged or
credential-backed server. The child cannot supply a port, start a server,
expand templates, call MCP tools, or follow redirects.
The pilot accepts only exact `docs://` URIs and a single UTF-8 text item (optional
MIME type `text/plain`).
It does not support SSE, authentication, remote or stdio servers, native Pi
MCP configuration, live requests from Code Mode, or pyramidal routes.
With both features enabled, Code Mode can consume the exact approved
same-assignment snapshot without a new MCP request. Nothing is replayed
on resume.

Set `"mcp_list": true` and allow `mcp.resource.list` on the exact server
name to also offer one `harmony_list_mcp_resources({server})` call.
Harmony separately reviews the listing request and returns only the
already-assigned, currently readable text URIs found on the first page.
No titles, descriptions, counts of other entries, templates, or pagination
tokens are returned. Not finding a URI on that page does not mean the
resource is absent. Listing never grants read permission or replaces the
two reviews for opening a resource.

## Scoped Web

Set `web_urls` and/or `web_queries` in the launcher profile to opt in
on direct jobs. Both are exact allowlists; there is no general browsing.
Harmony checks the active child policy for the normalized URL or query,
then asks the operator to review the exact request and destination before
contacting anything. Approvals never carry over from the primary or a
previous job. At most two requests are reviewed in an assignment.

- **Fetch** uses the enabled public-HTTPS backend. It never follows a
  redirect or opens links in the response. It returns bounded plain text
  from the requested page.
- **Search** uses only reviewed direct Harmony providers. The host may
  use its configured provider credentials, but the secondary never
  receives those credentials. Codex and other account-backed fallback
  are excluded. Search results never open their own links.

The child receives at most 4 KiB of untrusted text per response. The secondary
runner does not resend a failed tool call. Within one approved search, the
backend may fail over only among the reviewed direct providers. Harmony
rechecks permissions before forwarding evidence or a report. A new prompt
in a saved child does not re-send earlier scoped Web exchanges.

## Scoped skills

With `HARMONY_SKILLS_ENABLED=1`, a direct secondary can request a skill
listed by exact ID in its launcher profile's `skill_ids`. The `skill`
permission applies to each ID. Even when the rule says Allow, Pi asks
once to share that exact `SKILL.md` text with the identified worker.
At most two skill reviews are allowed per assignment.

Only the operator-owned Harmony skill text (up to 8 KiB) is shared. Pi does
not list or open bundled files, expand native Pi skill commands, run scripts,
or give the worker new permissions. If the skill or its authorization
changes, the stale text or report is withheld. In saved children, previous
reports stay in the local journal and are not sent to the model again.

## Restricted implementers

Set `patch_targets` and/or `terminal_commands` in the launcher profile
to opt into these tools on direct jobs. They are off by default. The launch
policy still applies; a profile that denies an action cannot gain it here.
Both effects require their own operator review, even in permissive mode.

- **Patch:** Launch Pi from the trusted project root, without an external
  formatter. The secondary can preview one update to an existing listed
  file. Preview returns a fresh job-local revision handle, not the internal
  approval digest or live file content. Apply accepts that exact handle, shows the operator the
  diff, and checks the file again before writing. No creation, deletion,
  rename, or multiple files. Only one apply review per assignment.
  Inspect the file before retrying an uncertain outcome.
- **Terminal:** Requires isolated mode configured for the same project. Configure exact single-line
  commands without credentials, and permit execution and observation.
  The secondary may request at most one attempt per assignment. It runs
  for at most four seconds and may return up to 2 KiB of untrusted output.
  It gets neither project files nor host home or network access, and no
  input, reusable session handle, or background job. If the command is
  confirmed finished but the backend withholds output, no output is shared
  and the command is not retried.

For frozen evidence, specialized proposals, or writable ephemeral Knowledge workflows, pass
`task` instead of `prompt`; that route retains the existing snapshot contracts.
`read_snapshot` and `check_snapshot_json` are not needed to send a prompt.
Secret, personal Memory, trusted shell, open browsing and subdelegation remain
unavailable to direct secondary jobs.

See [agent frontmatter](../reference/agents.md) and the
[permission catalogue](../reference/permissions.md#action-catalogue).

## Configure the launcher

Requires Linux, an absolute `HARMONY_READ_ROOT`, and a named primary profile
that explicitly permits delegation. Even without snapshots, Rust verifies
that Pi is inside the designated project. Pi shows the verified project
and working directory before approval. The job and its proposal are
retired if that directory identity changes. The capability is off by default.

| Setting | Meaning |
| --- | --- |
| HARMONY_SECONDARY_ENABLED | Set to 1 to register the tool. |
| HARMONY_SECONDARY_PROFILES | JSON array of selectable profiles. Each entry declares an ID, exact permitted relative paths, and whether an operator question is allowed. |
| HARMONY_SECONDARY_ENDPOINT | Trusted OpenAI-compatible chat completions URL supporting `parallel_tool_calls: false`, HTTPS or HTTP at literal 127.0.0.1. Redirects are not followed. |
| HARMONY_SECONDARY_MODEL | A fixed model ID for routes that explicitly use the launcher model. Direct secondary assignments use a Markdown model or inherit the active primary model. |
| HARMONY_SECONDARY_TOKEN | Optional dedicated bearer token. Pi's login, configuration and provider credentials are not inherited. |

For example, configure the named primary profile with these rules:

~~~json
{
  "profile": "primary",
  "profiles": {
    "primary": [
      { "action": "delegate", "resource": "reader", "effect": "ask" },
      { "action": "read", "resource": "README.md", "effect": "allow" },
      { "action": "question", "resource": "operator", "effect": "ask" }
    ]
  }
}
~~~

Create the operator-owned file ~/.pi/harmony/agents/reader.md, without
group or world write access. This first version accepts the following
frontmatter format followed by Markdown:

~~~markdown
---
role: secondary
name: Evidence reviewer
description: Review approved snapshots and cite the source of each finding.
---
Summarize what is supported by the provided snapshots. Cite each source.
~~~

The file name determines the ID. A description is required. No extension code or skills are loaded
into the secondary. The launcher always chooses the endpoint, optional credential, and default
model. Use a dedicated credential if the endpoint requires one.

### Allow selection among profiles

Set [`HARMONY_SECONDARY_PROFILES`](../reference/secondary-profiles.md), even for one secondary:

~~~sh
export HARMONY_SECONDARY_PROFILES='[
  {"id":"reader","files":["README.md"],"question":true},
  {"id":"triage","files":[],"question":false}
]'
~~~

Create a Markdown definition for each ID and allow `delegate` for each
intended ID in the named primary policy. The primary model supplies the
`agent` ID in `start`; the operator sees that ID, the name, and whether
the job can ask a question in the approval dialog. A job never switches
profiles after approval.

Use an optional matching `permission_profile` to narrow a secondary
under the launcher policy, and `deny` in that secondary's Markdown to
block specific resources. See [agent permissions](../reference/agents.md#restrict-a-secondary-with-a-permission-profile).

The profile's paths are exact and relative to the Pi working directory;
no globs, absolute paths, empty components, `.` or `..`. A path must
also pass the effective Read policy. Snapshot jobs need it in their approved
inputs; live jobs need separate approval for its exact contents. An empty list
permits no project file access. A secondary can ask one private free-text
question in an unsaved assignment if the profile flag is enabled and its
effective policy permits `question` on `operator`. Saved children, Code
Mode and pyramidal routes do not get this tool. The answer grants no
permission for other actions.
Markdown is guidance, not authority. Secondaries are not offered writes,
shell execution, or subdelegation. Malformed or conflicting launcher
configuration does not enable the tool.

### Configure model and generation settings

A secondary with a description may add these fields after any permission
profile and denials. For example, these lines select a configured
reasoning model, set its effort explicitly, and reserve two calls for
tools and one for the final answer:

```yaml
model: worker-provider/reviewer
thinking: high
max_steps: 3
```

| Setting | Behavior |
| --- | --- |
| `model` | Exact `provider/model` in Pi's registry, using the OpenAI Chat Completions adapter and the same endpoint as the launcher. Harmony sends the registered model ID to the dedicated endpoint. The response must report the exact selected ID, not an unrelated alias. If omitted, inherit the primary's active model ID when the assignment starts and use its matching registry entry on the dedicated route. |
| `thinking` | A level the registered model supports. For reasoning models, the transport supports only flat `reasoning_effort` (OpenAI's API, or a registry entry declaring OpenAI thinking format and reasoning-effort support). `off` for a reasoning model requires an explicit mapping. If omitted, inherit the primary's active thinking level independently of the model selection. |
| `temperature`, `top_p` | Optional sampling on non-reasoning Chat Completions models only. Omitted fields are not sent. |
| `max_steps` | Integer from 1 to 6. Omitting it keeps six calls per job, including calls before and after an operator answer. No tools are offered on the last call. |

The registry supplies the model ID and compatibility metadata. If the
primary uses a different transport, inheritance requires a unique
registry entry for the **same model ID** on the dedicated secondary
Chat Completions endpoint. The primary's credentials, endpoint, history,
and sampling preferences are not copied. The independently configured
secondary route and its permissions are still required. An unsupported
model or reasoning level is refused before dispatch; specify a compatible
model or thinking level in the secondary's Markdown. Models with
gateway routing restrictions the secondary transport cannot enforce
remain unavailable.

Pi shows the effective destination, model, settings, and step limit
before approval. An approved worker keeps its model and reasoning level
for that assignment; changing the primary model never changes the
existing worker or authorizes sending its report to a different
recipient. An idle direct job can be resumed from its original primary
recipient; changing recipients interrupts a live call. There is one
pending job per primary session. If the original model is unavailable, run
`/harmony secondary cancel` to discard the pending assignment without
reopening it or sharing its contents. A fresh assignment takes fresh
defaults. If a saved job from an older Harmony release no longer matches
its verified scope, start a new saved secondary instead of retrying the
old checkpoint. The pyramidal pilot's explicitly pinned
child and worker models are configured separately.

A job response gives its `job_id` and `next_action`. Use `wait` when ready
and `resume` when the secondary has a pending private question. If the
operator dismisses that question, the response has `next_action: null`;
do not reopen it without an operator request.

## Reuse a completed secondary

To opt into local persistence, use `start` with an eligible `agent`,
`task` and `session_title`. Approve the exact assignment and storage in
Pi. `start` returns an ID for the reusable session and a separate job ID
for the current assignment. Use the job ID with `wait`; opening Pi or
selecting a session ID does not dispatch work.

For another assignment, call `start` with the same `agent` and
`session_id`, plus a new `prompt` (or `task` for a snapshot assignment). An optional `session_title` updates the
title after the assignment completes. Review the exact previous task and
report plus the new task and recipient before accepting. The operation
is not `resume`, which still answers a pending operator question in an
ordinary in-memory job.

Reusable assignments support direct prompts or analysis with approved text
snapshots. They do not support live reads, operator questions, proposals,
textual reviews or check receipts. For snapshot assignments, submit the
same ordered snapshot paths on a follow-up. Harmony verifies the read
policy again, captures fresh bytes, and refuses to disclose the previous
report if the evidence differs. Start a new session for changed evidence.

Legacy records under `~/.pi/harmony/sessions/secondary/` store the task,
report, title, dates and an evidence digest, not the snapshots or their
tool responses. A report may quote approved material. Do not include
secrets in saved work. Raw worker tokens are not stored. Harmony binds a reusable session to
the worker credential with a keyed digest and refuses reuse after
credential rotation. It cannot verify whether a provider changed the
account behind an unchanged credential. The primary transcript stores
an opaque checkpoint instead of the direct tool report. The primary
can still quote or summarize that report in a regular message, which Pi
can save in its transcript. The previous task and report are shared
again only after new approval.

Reuse requires the same persistent primary session and an unforked
descendant of the saved checkpoint, the same project, policies, secondary
definition, guidance, and both model destinations. Changing any of these
requires a new session. Use one writer per primary journal. Harmony
rejects a stale journal before review, dispatch and publication. For a
launcher-enforced reservation, use `HARMONY_SESSION_SINGLE_WRITER=1 pi`
with other launcher instances closed. This excludes cooperating Pi
processes under the same operator home; it is not a per-journal lock and
does not cover base Pi started directly.

Cancelling before `wait` does not claim a round. A claim is recorded
before the first worker call. A native result becomes reusable only after
its private checkpoint is durable and the parent acknowledges it. Each
child session is capped at 32 rounds. Child sessions are not archived or
deleted individually.

### Continue after an interruption

From the original primary branch, use the same child ID and a **different**
prompt. Set `recover_interrupted: true` on the delegation's `start` request
and approve the new assignment. Harmony keeps the original worker pin and
passes only previously acknowledged exchanges plus the new prompt. It
does not treat the interrupted attempt as evidence, infer whether external
effects occurred, or submit it again. If the new work depends on those
effects, verify the external state first.

Recovery requires the Harmony launcher's exclusive writer gate. Harmony
preserves and verifies interrupted files privately under
`~/.pi/harmony/sessions/interrupted-children/` before releasing the
old claim. If the backup cannot be verified, the interrupted turn stays
blocked. The interruption backup stays separate from family archives.
One replacement attempt per round is supported. Old first-turn records
without a verifiable scope and older dangling acknowledgments are kept but
cannot be recovered in place. If a result was already acknowledged before
Pi stopped, it stays in the child history; it is not delivered again
automatically.

### Browse child sessions

From the owning primary, run `/session children` or choose **Child sessions…**
in `/session`. In RPC, run `/harmony sessions children`. Select a verified
child to see its own prompts and replies. Use **Earlier text**, **Later text**,
**Previous child**, **Next child**, or **Back to child sessions** to navigate.
In a compact terminal, use ←/→ to page through wrapped text and ↑/↓
to reach the available actions.
The view opens at the newest saved text. Closing it returns to the primary
without selecting a different model, appending messages, or dispatching work.
The picker checks the 64 most recently updated child candidates on the
current primary branch. It shows only acknowledged history: if a later
turn was interrupted, the last completed exchange remains viewable.
It does not open unverified or interrupted turns as writable sessions.

### Archive or restore an entire family

From a different saved session in the same project, use the parent ID:

| Command | Effect |
| --- | --- |
| `/harmony sessions archive-family <ID>` | Put the inactive parent and all verified native children in one private gzip archive. Originals are removed only after verification. |
| `/harmony sessions restore-family <ID>` | Restore the family in its original project without opening a session or replacing existing files. |
| `/harmony sessions purge-family <ID>` | Permanently delete a verified archived family after explicit confirmation. Active families cannot be purged. |

These manual commands require the Harmony launcher and exclusive access to
the session store. They refuse incomplete, altered, or legacy checkpoint
families. The archive includes the child journals and checkpoints, not
provider credentials or the local session binding key. It is compressed,
not encrypted, and is intended for the same Harmony installation and
original session directory.

If restore publishes the parent but cannot remove the archive, retry
`restore-family` from another session before reopening the restored family.
The retry removes only the redundant archive and only if every restored
member still matches. If an operation reports partial cleanup, inspect the
state before retrying and do not manually remove surviving files.

Startup cleanup uses the same inactivity and confirmation settings for
settled families. It archives at most one family from the current project,
only when the parent and every child file meet the inactivity threshold.
Declining the cleanup review does not skip the offered family in the scan.
The shared 128-family quota never evicts existing archives. An interrupted
archive can finish at quota only by reusing its exact verified copy. Use
`restore-family` or explicitly `purge-family` to free space. No family is
permanently deleted by automatic cleanup.

### Quarantine an abandoned child journal

From a different saved session in the original project, run
`/harmony sessions quarantine-orphan <child ID>`. The child ID is the
directory name under `~/.pi/harmony/sessions/children/`. Pi asks before
moving anything. It keeps recent or ambiguous journals, and those with a
live primary, a protected archive, or a reference in a live transcript.
Every journal segment must be at least seven days old, and incomplete
filesystem scans or unrecognized live parent links block the operation.
Close any Pi instance that bypasses the Harmony launcher before using this
command; the writer lock only covers cooperating instances.

On approval, the verified journal directory moves intact to
`~/.pi/harmony/sessions/quarantined-children/<child ID>/`. No content goes
to a model. The private quarantine holds up to 128 directories; nothing
is evicted or purged automatically. Separate claims and checkpoints are
left in place. If the original parent is recovered later, keep the
quarantined directory as evidence; no child is automatically reattached
or replayed.

### Child session lifecycle

Direct child sessions use separate, per-turn Pi journal segments under
`~/.pi/harmony/sessions/children/`. A child belongs to its originating
primary session and originating branch, even after later turns. The primary's transcript records an opaque
link, not the full child history. Pi can also record the original prompt
as an argument in the primary's delegation call. Use the same child ID to continue it
after reopening the parent. The current pilot protects linked sessions
from individual deletion and archival. Family retention is separate
from ordinary session cleanup. Reopening a session never dispatches work by itself.
A checkpoint created before native child journals can still use `task` with
the original profile, recipient, and snapshot scope. It is not automatically
imported. To start a native child, use a new `prompt` without that old ID.

## Use a secondary

| Action | Input | Behavior |
| --- | --- | --- |
| catalog | None | List eligible launcher-configured IDs, names, and descriptions for the current primary. No worker call or permission grant. |
| start | `agent` and either `prompt` or `task`; for reusable analysis, `session_title` or `session_id`. Use `task` with `files`, `knowledge`, `json_check_snapshots`, `json_read_snapshots`, `proposal_targets`, or `candidate_id`. | Review the exact assignment and destination before dispatch. For snapshot assignments, review the captured text as well. No provider call yet. |
| wait | `job_id` | Run the job until completion or a question. Snapshot jobs read approved files by index; eligible direct jobs may request a live text read for operator review. |
| resume | job_id | Open the pending question in Pi. Pi shows the approved profile, endpoint and model receiving the answer. Only the operator can supply it; it stays in memory and grants no permissions. Use wait to continue. |
| cancel | job_id | Discard the job and its private context. Aborting a running turn also cancels the model request. |

For snapshot jobs, `start` accepts at most four regular UTF-8 files, up to 4096 bytes each,
already allowed by the primary's ordinary read policy. Directory policy
also applies. Hard links, symlinks, mount crossings, common credential
paths and remembered read approvals cannot grant access. The review shows
the full captured text, escaped for display. It is not saved in Pi's tool
history. It is sent only to the approved endpoint, when the secondary asks
for the snapshot by index.

One job per primary session, up to six secondary model calls and one
operator question when authorized. Each wait has a bounded provider deadline;
operator questions have no response countdown. No pending jobs or answers
survive closing Pi or switching branches. Changing the primary model keeps
an idle job private to its original recipient, but drops proposal candidates.
If Pi observes a change to the launch scope or to the worker URL, model, or
credential, it retires the job, including before another provider call.
Restoring the old settings does not revive an invalidated job or retract
data already sent. A result is untrusted evidence and is delivered once
to the approved primary model, without keeping its text in reusable tool
history. Start parameters still appear in that history:
do not paste secrets into the task.

### Private temporary text

An approved direct secondary job can call `scratch_files` to list, read,
write or remove text it creates under its virtual `/tmp/harmony/`. No
additional approval is needed. Paths are local to that job, even when
another job or the primary uses the same name. These are not real paths
that the model can open, and they do not grant access to the project,
Terminal, primary Scratch, or another worker. Code Mode workers and
pyramid pilot branches do not get this tool.

The area survives an operator question within the same job. Completion,
cancellation or retirement discards it. A new assignment starts empty
even if it reuses a saved secondary session. Scratch files and tool
messages are not checkpointed or automatically attached to the report.
A report can still quote its own work, so never put credentials in
scratch. The existing model-call budget applies, and each call's
arguments are limited to 2 KiB. Scratch warns when its backing filesystem
runs low.

## Propose and review without writing

Use selectable profiles and opt in separately to each capability:

~~~json
[
  {"id":"implementer","files":[],"question":false,"proposal_targets":["draft.txt"]},
  {"id":"reviewer","files":[],"question":false,"review":true}
]
~~~

The primary policy must grant `delegate` for each ID, `delegate.propose`
for every permitted target relative to the verified project root,
`patch.syntax` (resource `patch`, effect
`allow`) for the syntax parser, and `delegate.review` for the reviewer
ID. The operator must also approve each exact task. These grants do not
authorize a Patch apply or a shell command.

Start the implementer with exact `proposal_targets` relative to Pi’s working directory, then wait. Rust checks
the syntax of the returned patch text without opening project files. A
proposal cannot escape its approved scope: a move counts both names, and
additions and move destinations require all potential new parents to be
listed. The limit is 16 task targets and 4096 UTF-8 bytes of patch text.
A successful result is a `proposal_ready` receipt containing a
`candidate_id`, not a diff or an approval credential.

Start the reviewer with that `candidate_id` instead of targets. The
operator sees the exact proposal and the approved snapshots before sending
either. The resulting textual review identifies the sealed candidate and
the revision of its approved evidence, including the exact snapshot index
order. It does not attest that every approved snapshot was requested or
that the patch will apply.
Only the current proposal is held in memory for the same primary
session, working directory, model, and unchanged launch scope. It is
not restored from a tool receipt and is dropped on branch or model
changes, cancellation, and observed revocation.

A selectable profile can opt into the [native JSON syntax check](../../developer/reference/secondary-checks.md).
Checked snapshots are validation-only unless the job explicitly requests
and the operator approves text access too.
External checks and brokered application remain design work. These jobs
never execute commands, apply proposals, or authorize any later write.
