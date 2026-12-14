# Read-only secondary agents

A secondary analyzes approved snapshots in an independent, in-memory conversation.
The Pi extension owns the provider request and the two available operations:
reading one sealed input snapshot and asking the operator a question. The
secondary cannot open live paths, run Shell, use other network tools, edit the
project, or delegate work of its own.

For frontmatter, primary declarations, and the full permission list,
see the [agent reference](agents.md).

## Configure the launcher

Requires Linux, an absolute HARMONY_READ_ROOT, and a named primary profile
that explicitly permits delegation. Even without snapshots, Rust verifies
that Pi is inside the designated project. Pi shows the verified project
and working directory before approval. The job and its proposal are
retired if that directory identity changes. The capability is off by default.

| Setting | Meaning |
| --- | --- |
| HARMONY_SECONDARY_ENABLED | Set to 1 to register the tool. |
| HARMONY_SECONDARY_AGENT | Single-agent mode: ID of the local Markdown definition. Cannot be combined with HARMONY_SECONDARY_PROFILES. |
| HARMONY_SECONDARY_PROFILES | JSON array of selectable profiles. Each entry declares an ID, exact permitted relative paths, and whether an operator question is allowed. |
| HARMONY_SECONDARY_ENDPOINT | Trusted OpenAI-compatible chat completions URL supporting `parallel_tool_calls: false`, HTTPS or HTTP at literal 127.0.0.1. Redirects are not followed. |
| HARMONY_SECONDARY_MODEL | Model ID for that endpoint. |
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

The file name determines the ID. See [legacy definitions](agents.md#update-a-legacy-secondary-definition)
if your file does not yet have a description. No extension code or skills are loaded
into the secondary. The launcher always chooses the endpoint, optional credential, and default
model. Use a dedicated credential if the endpoint requires one.

### Allow selection among profiles

Instead of setting HARMONY_SECONDARY_AGENT, set HARMONY_SECONDARY_PROFILES:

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
block specific resources. See [agent permissions](agents.md#restrict-a-secondary-with-a-permission-profile).

The profile's paths are exact and relative to the Pi working directory;
no globs, absolute paths, empty components, `.` or `..`. A path must
also pass the primary's ordinary Read policy and appear in that job's
approved snapshots. An empty list permits no file access. A question
requires both the profile flag and the primary Questions policy.
Markdown is guidance, not authority. Neither mode offers secondary writes,
shell execution, or subdelegation. Malformed or conflicting launcher
configuration does not enable the tool.

### Configure model and generation settings

A secondary with a description may add these fields after any permission
profile and denials. For example, these lines select a non-reasoning model
and reserve two calls for tools and one for the final answer:

```yaml
model: worker-provider/reviewer
temperature: 0.2
max_steps: 3
```

| Setting | Behavior |
| --- | --- |
| `model` | Exact `provider/model` in Pi's registry, using the OpenAI Chat Completions adapter and the same endpoint as the launcher. Harmony sends the registered model ID to the dedicated endpoint. An explicit selection requires that the response report that exact ID; configure an exact ID rather than an alias that reports a different model. If omitted, use `HARMONY_SECONDARY_MODEL`. |
| `thinking` | A level the registered model supports. For reasoning models, the transport supports only flat `reasoning_effort` (OpenAI's API, or a registry entry declaring OpenAI thinking format and reasoning-effort support). `off` for a reasoning model requires an explicit mapping. If omitted, the provider chooses. |
| `temperature`, `top_p` | Optional sampling on non-reasoning Chat Completions models only. Omitted fields are not sent. |
| `max_steps` | Integer from 1 to 6. Omitting it keeps six calls per job, including calls before and after an operator answer. No tools are offered on the last call. |

Without an explicit `model`, sampling or thinking requires a unique match
for the launcher's model ID and endpoint in Pi's registry. The registry
is used only for the model ID and compatibility metadata. Harmony never
inherits the primary's endpoint, credentials, history, thinking setting,
or sampling preferences. The launcher profile and snapshot permissions
remain unchanged. Models with OpenRouter or Vercel AI Gateway routing
restrictions are rejected before dispatch: the secondary transport
cannot enforce their upstream provider selection.

Pi displays the effective destination, model, optional settings, and step
limit before operator approval. An unsupported combination is refused
before dispatch. If the definition or effective settings change, approve a
new job. Legacy secondary files without a description still use the
launcher model and original generation defaults.

## Use a secondary

| Action | Input | Behavior |
| --- | --- | --- |
| catalog | None | List eligible launcher-configured IDs, names, and descriptions for the current primary. No worker call or permission grant. |
| start | task; agent (required in selectable mode); optional files, json_check_snapshots and json_read_snapshots; either proposal_targets or candidate_id | Show the exact task, destination, and captured text of each snapshot in a paginated review. No provider call yet. |
| wait | job_id | Run the job until completion or a question. It requests an approved snapshot by index, not by a live path. |
| resume | job_id | Open the pending question in Pi. Pi shows the approved profile, endpoint and model receiving the answer. Only the operator can supply it; it stays in memory and grants no permissions. Use wait to continue. |
| cancel | job_id | Discard the job and its private context. Aborting a running turn also cancels the model request. |

Start accepts at most four regular UTF-8 files, up to 4096 bytes each,
already allowed by the primary's ordinary read policy. Directory policy
also applies. Hard links, symlinks, mount crossings, common credential
paths and remembered read approvals cannot grant access. The review shows
the full captured text, escaped for display. It is not saved in Pi's tool
history. It is sent only to the approved endpoint, when the secondary asks
for the snapshot by index.

One job per primary session, up to six secondary model calls and one
operator question when authorized. Each wait has a bounded provider deadline;
operator questions have no response countdown. No jobs or answers survive
closing Pi or switching branch or primary model. If Pi observes a change
to the launch scope or to the worker URL, model, or credential, it retires
the job, including before another provider call. Restoring the old settings
does not revive an invalidated job. This cannot retract data already sent. A result is untrusted evidence and
is delivered once to the approved primary model, without keeping its text
in reusable tool history. Start parameters still appear in that history:
do not paste secrets into the task.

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

A selectable profile can opt into the [native JSON syntax check](secondary-checks.md).
Checked snapshots are validation-only unless the job explicitly requests
and the operator approves text access too.
External checks and brokered application remain design work. These jobs
never execute commands, apply proposals, or authorize any later write.
