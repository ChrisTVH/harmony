# Agents and permission reference

This page describes the shared agent file format and the permission IDs
accepted today. Validation of a Markdown file is separate from activation.
[Model and generation settings](#model-and-generation-settings) are optional
for both roles and do not alter their permissions.

An agent definition supplies instructions. The trusted launcher selects
a profile and sets the rules; the backend checks the requested resource.
Neither Markdown nor a model-generated instruction grants access.

## Common Markdown format

Agent definitions live in `~/.pi/harmony/agents/<id>.md`. The filename
supplies the ID: 1–48 lowercase ASCII letters, digits or hyphens.
The strict format requires three fields in this order: `role` (`primary`
or `secondary`), `name` (a display label up to 64 UTF-16 code units), and
`description` (one line up to 160 UTF-16 code units). Name and description
must be nonempty and contain no control or formatting characters. A
nonempty Markdown body follows the closing delimiter. LF and CRLF line
endings are accepted.

The description explains when to choose the agent. The body contains the
agent's instructions. Neither grants permissions. The primary sees
eligible descriptions in the secondary catalog, never the agent body.

The format is not a general YAML configuration. Files with unknown
roles, duplicate fields, missing instructions, or extra fields are
rejected. For example, this file is **rejected**:

```markdown
---
role: secondary
name: Evidence Reviewer
description: Review approved evidence.
permissions: ["*"]
---
Review the requested evidence.
```

After `description`, both roles may specify `permission_profile` and a
secondary may then specify `deny`. Either role may then declare
[generation settings](#model-and-generation-settings). `tools` is not
an accepted frontmatter field. Files must be UTF-8, at most 8 KiB, and regular files
owned by the operator. Harmony pins the directory chain under the
operator's home, rejecting symlinked directories and directories writable
by other users. Agent files must not be symlinked, hard-linked, modified
while being read, or writable by the group or everyone.

## Primary agent: current declaration

A primary is the agent Pi runs in the operator's conversation. Harmony
currently defines its **permission profile** in the launcher's
`HARMONY_PERMISSION_RULES` JSON. The [Linux launcher](setup.md#use-harmony-by-default-on-linux)
selects the bundled `harmony` primary by default. Supply
`~/.pi/harmony/agents/harmony.md` to customize it. A missing override uses
the bundled definition; an invalid or unsafe override is rejected.
Set `HARMONY_PRIMARY_AGENT` to a
primary Markdown ID in the same trusted launcher and open a new Pi session.
Without this setting, the primary remains Pi's default. For example, with
an existing launcher policy naming `coordinator`, save the following as
`~/.pi/harmony/agents/build.md` and select it with `HARMONY_PRIMARY_AGENT=build pi`:

```markdown
---
role: primary
name: Project Coordinator
description: Coordinate work and verify delegated results.
---
Confirm the intended outcome, choose the next step, and review delegated results.
```

A primary definition also cannot run as a secondary, even if its ID
appears in the secondary profile list.

For a primary that can read the repository README and delegate it to a
secondary named `reviewer`, put this JSON in `HARMONY_PERMISSION_RULES`
and launch from the verified project root:

```json
{
  "profile": "coordinator",
  "profiles": {
    "coordinator": [
      { "action": "status", "resource": "backend", "effect": "allow" },
      { "action": "read", "resource": "README.md", "effect": "allow" },
      { "action": "delegate", "resource": "reviewer", "effect": "ask" }
    ]
  }
}
```

Actions without a matching rule are denied for a named profile. Pi still
chooses the primary model. Use a fresh conversation when switching to a
different profile or policy; an old conversation does not acquire the
new profile's authority. See [launch policy and resume behavior](permissions.md#primary-tool-catalogue-in-pi).

The selected file must declare `role: primary`. If it declares
`permission_profile`, that value must match the named launcher profile.
The Markdown body is reloaded before each normal model request, including
a follow-up request after a tool. An invalid or missing definition blocks
the request rather than falling back to another agent. Neither reading nor
editing the file changes the backend policy.

A session binds to the launcher agent ID and permission scope, not to the
text revision. Save changes to the same agent without restarting Pi. To
select another agent or profile, start a fresh session; Harmony refuses to
send an existing conversation under a different scope. It does not migrate
history from unbound sessions.

## Secondary agent: current frontmatter

Create `~/.pi/harmony/agents/reviewer.md` as an operator-owned regular
file with the shared frontmatter and a nonempty Markdown body:

```markdown
---
role: secondary
name: Evidence Reviewer
description: Review a change using approved snapshots.
---
Review only the approved snapshots. Separate observations from conclusions.
```

Use the following JSON value for `HARMONY_SECONDARY_PROFILES` with the
primary example above:

```json
[
  { "id": "reviewer", "files": ["README.md"], "question": false }
]
```

| Selectable profile field | Meaning |
| --- | --- |
| `id` | Matches the Markdown filename without `.md`. |
| `files` | Exact text snapshot paths relative to Pi's working directory; no globs. The primary must already have ordinary Read access to each path. |
| `question` | Whether the job may ask one operator question. Also requires the primary's `question` policy to permit it. |
| `proposal_targets` | Optional exact paths for an inert patch proposal. Requires `delegate.propose` and `patch.syntax`; it cannot apply a patch. |
| `review` | Optional opt-in to textual review of an exact candidate. Requires `delegate.review`. |
| `json_check` | Optional opt-in to JSON syntax checks. Requires `delegate.check` and approval of the exact input snapshot. |

Use Linux, an explicit absolute `HARMONY_READ_ROOT`, and set
`HARMONY_SECONDARY_ENABLED=1`, `HARMONY_SECONDARY_ENDPOINT`, and
`HARMONY_SECONDARY_MODEL` in the trusted launcher. The endpoint may use
a dedicated `HARMONY_SECONDARY_TOKEN`. The single-agent setting
`HARMONY_SECONDARY_AGENT` is an alternative, not an additional selector.
See the [secondary setup and job lifecycle](secondary.md) for exact
limits, eligible endpoints, and the operator review.

A secondary has an independent context. The named primary policy, the
selected secondary profile, and approval of the specific job all have
to permit the operation. Existing primary approvals do not transfer.
Secondaries cannot access live files, run Terminal, use Web tools,
delegate again, or write to the project. A proposal or textual review
does not authorize a later write.

### Restrict a secondary with a permission profile

An optional `permission_profile` in the Markdown must exactly match the
same field in that agent's entry in the trusted
`HARMONY_SECONDARY_PROFILES` launcher list. The referenced name must exist
in `HARMONY_PERMISSION_RULES.profiles`. Leaving both fields absent preserves
the previous mode; specifying only one or an unknown profile blocks the
secondary. A primary's reference is parsed but does not yet select a
profile: the primary still runs under the launcher's selection.

For example, a secondary Markdown header can contain:

```markdown
---
role: secondary
name: Evidence Reviewer
description: Review approved snapshots.
permission_profile: review-worker
deny: [{"action":"read","resource":"private/*"},{"action":"question","resource":"operator"}]
---
Review only the provided evidence.
```

Add `"permission_profile":"review-worker"` to this agent's launcher entry
and define `review-worker` in the launcher policy. Give that profile an
explicit `delegate` rule for this agent ID and explicit rules for any
other permitted actions. An unmatched named-profile action is denied.
Harmony takes the more restrictive of the effective primary decision
and the worker profile. In the worker profile, a matching Deny or Ask
is not overridden by an Allow. A matching frontmatter denial blocks
regardless of either decision. Neither a named profile nor Markdown can
grant tools, exceed the launcher allowlist, or waive job approval.

The optional `deny` field is a one-line JSON array of up to 16 objects
with exactly `action` and `resource` keys. Actions are `delegate`,
`delegate.propose`, `delegate.review`, `delegate.check`, `patch.syntax`,
`read`, and `question`; use `*` for all these actions. Resources use the
policy matcher's whole-value `*` and `?` wildcards. Use project-root-relative
file paths for Read and proposal targets. Snapshot capture and syntax
check require Allow because they have no separate approval channel;
Questions and delegated effects still use operator review.
Saved primary approvals are not used. Harmony revalidates the policy
and definition before and after worker calls; changing or removing the
definition invalidates the approved job.

### Discover eligible secondaries

Call `harmony_delegate` with `{"action":"catalog"}` for the eligible
secondary IDs, names and descriptions. Harmony checks the launcher
selection and the effective delegation policy before loading metadata.
Unconfigured, denied, missing, invalid, and primary definitions are not
listed. A legacy secondary without a description returns `null` in that
field. Markdown instructions are never included.

Harmony verifies the selected definitions again before exposing the catalog
or a worker report to the current primary model. A changed definition
withholds the pending result. Neither result is stored as a reusable tool
result. An entry is not a grant: `start` checks
the requested ID and scope again and requires operator approval for the
specific job even if the policy says Allow.

### Update a legacy secondary definition

A secondary file with `role` and `name` but no `description` is a legacy
definition. Explicit delegation still accepts it in compatibility mode.
The strict loader rejects it; add a concise `description: ...` line
immediately after `name`, keeping the filename, role, and Markdown body.
Harmony does not infer a description from instructions, and an empty or
invalid description is rejected even in compatibility mode.

## Action catalogue

Each rule has an `action`, a `resource`, and an `effect` of `allow`,
`ask`, or `deny`. The last ordinary match wins across global rules,
the selected profile, and launcher session rules. Multiple resources
take the most restrictive decision. See [rule precedence and saved
approvals](permissions.md#policy-configuration). Mandatory reviews and
tool opt-ins still apply even when the rule says `allow`.

| Action | Resource | What it authorizes or controls |
| --- | --- | --- |
| `status` | `backend` | Read backend readiness; requires Allow. |
| `plan.read` | `branch` | Read the current Pi branch checklist; requires Allow. |
| `plan.write` | `branch` | Replace the checklist; both plan actions must Allow. |
| `question` | `operator` | Open an operator questionnaire; answers do not grant unrelated permissions. |
| `skill` | Harmony skill ID | Load one local `SKILL.md`; Ask shows the exact instructions before delivery. Does not run scripts or grant any other tool. |
| `external_directory` | Canonical absolute directory | Gate the separately opted-in external text reader. The exact file also needs Read eligibility and operator review. It does not expand ordinary workspace access. |
| `read` | Workspace path | Read text or approve an exact range; ancestor traversal must already be allowed. |
| `view` | Workspace path | Read image data or a rendered PDF page in addition to Read; no saved visual grants. |
| `discover` | Workspace path | List, find or grep within the permitted workspace. Only an exact nonrecursive listing page can be interactively approved; find and grep do not prompt. |
| `patch.syntax` | `patch` | Parse patch text without filesystem access; requires Allow. |
| `patch.apply` | Source and destination paths, including ancestors | Review and apply an exact plan in an opted-in workspace; Read policy still applies to existing contents used by the plan. |
| `terminal.exec` | Exact command text | Review and start a local command. A named profile can use only the isolated Terminal mode. |
| `terminal.observe` | Connection-local terminal session ID | Read output and status through the observation path; requires Allow. |
| `terminal.input` | Connection-local terminal session ID | Review input or pipe EOF; the operation also needs observation permission. |
| `terminal.cancel` | Connection-local terminal session ID | Cancel the session; it does not grant access to its output. |
| `web.search` | Exact trimmed query | Approve sending a query to the reviewed provider. |
| `web.fetch` | Canonical HTTPS URL | Approve the exact destination before network access; no saved grants. |
| `delegate` | Secondary ID | Approve a specific read-only job; requires a named primary profile. |
| `delegate.propose` | Exact project-root-relative proposal paths | Allow an inert proposal for those targets, including both move paths and any missing parents that may be created. Requires a profile opt-in and `patch.syntax`. |
| `delegate.review` | Reviewer secondary ID | Review a specific sealed proposal; requires a profile opt-in and explicit approval to disclose it. |
| `delegate.check` | `json.syntax:<project-root-relative path>` | Validate an approved indexed JSON snapshot. No text is disclosed unless explicitly approved separately. |

`subagent` is an alias for `delegate`, including in hard denials. Both
spellings evaluate the same action and resource (secondary ID).

Workspace policy resources are relative to the configured project root
when `HARMONY_READ_ROOT` is set. Tool input paths are still relative to
Pi's working directory. Only eligible `read`, `discover` and `question`
approvals can be remembered. See [Skills and external directories](permissions.md#skills-and-external-directories)
for their launcher opt-ins. A new `harmony_skill` call reads the latest
`SKILL.md`; it does not inject skills into the global prompt. If the file
or permission changes between review and delivery, Harmony withholds it
and requires a new call. The [permissions guide](permissions.md#remember-an-operator-approval-in-pi)
describes the exact saved scope and how to revoke it.

## Operator guidance

On Linux, Harmony ships the following UTF-8 Markdown prompts. A file
with the same name in `~/.pi/harmony/` replaces that prompt, without
changing the other layers. They are plain instructions, not frontmatter.

| File | Recipient |
| --- | --- |
| `AGENTS.md` | Shared defaults for the primary and the approved secondary |
| `primary-behavior.md` | The primary in Pi only |
| `secondary-behavior.md` | The approved secondary only |

The launcher and backend still define permissions. For instructions, role
guidance takes precedence over shared defaults. Pi retains its native prompt,
including project-specific conventions for the current repository. A secondary
receives its own Markdown definition, which takes precedence over defaults
within the assigned task. It does not receive the primary prompt, project
instructions, private goals, or the parent's history.

Each guidance file may contain up to 8 KiB. A missing override uses
the bundled prompt for a selected Harmony primary or an approved secondary.
An empty local file disables its layer. A Pi launch without a selected
Harmony primary keeps using local guidance only. Invalid overrides do
not fall back to bundled prompts.
The operator must own the files and the containing directories, without group
or world write access. Guidance files must be regular, single-link files;
Harmony rejects symlinks in `.pi/harmony` and in the guidance filenames.

Pi reloads Harmony guidance before each normal model request, including
between tool steps. It replaces only Harmony's named sections in the outgoing
transcript; Pi's own tool declarations and other system instructions remain.
Identical guidance documents appear once, with the more specific copy preferred.
Previously stored Harmony sections are excluded from the outbound prompt. Do
not put secrets in these files or expect this to erase old session records.
When an already used instruction layer changes, Pi displays a short entry in
the chat naming the layer. This entry contains no instructions and is not
sent to the model. Invalid guidance stops a selected Harmony primary
before dispatch; plain Pi without a selected Harmony primary warns and
omits invalid guidance.
If another Pi extension supplies a complete replacement system prompt,
Harmony does not claim that its guidance was sent. A selected Harmony
primary refuses to run under that replacement. For a secondary, invalid
guidance blocks delegation. The approval
shows the exact guidance and its recipient; changing the approved guidance
invalidates that job instead of substituting new instructions.

## Model and generation settings

### Primary

A primary may add these optional fields after its permission profile, if
present. The launcher still selects the agent and its permission policy.

```markdown
---
role: primary
name: Project Coordinator
description: Coordinate work and verify delegated results.
permission_profile: coordinator
model: my-provider/my-model
temperature: 0.3
top_p: 0.9
max_steps: 12
---
Confirm the intended outcome and verify the result.
```

| Field | Supported value |
| --- | --- |
| `model` | An exact `provider/model` in Pi's model registry and current model scope, with configured authentication. No virtual model or fallback. |
| `thinking` | A level the selected model declares in Pi: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Unsupported values are refused, not clamped. |
| `temperature` | Number from 0 to 2. Explicit sampling is only supported on non-reasoning models using the OpenAI Chat Completions adapter. |
| `top_p` | Number greater than 0, up to 1. The same sampling restriction applies. |
| `max_steps` | Integer from 1 to 128. Caps logical assistant model calls in one run, excluding transport retries and separate summary requests. |

Omitted fields keep Pi's normal model and thinking resolution, the provider's
sampling defaults, and Pi's normal run behavior. A model override uses Pi's
normal thinking default for that model unless `thinking` is specified. Harmony
applies generation settings at the start of each run and restores the previous
session model and thinking level when the run settles. A private session entry
records the previous selection before applying a temporary override.
Harmony recovers that selection before the next primary request after an
interruption; if it cannot verify the original selection, it stops. It
does not summarize while restoration is pending. Edits to these fields
take effect on the next run, not during a generation already in progress.
Prompt text still reloads at the next normal model request.

Harmony reserves the last permitted model call for a final answer. It
removes tool declarations from that request and rejects any unexpected
tool call without running it. It never sends an extra model call past the
limit. These settings neither grant permissions nor alter global Pi
preferences.

Unlike OpenCode 2.5.1, where an explicit session model wins over an agent
default, an explicit Harmony agent model applies to the current run and is
restored afterward. Pi checks the requested thinking level against its model
registry instead of resolving an OpenCode variant. Harmony shares OpenCode's
final-answer step, but omits tool declarations in that request rather than
sending a provider-specific tool choice.

### Secondary

A described secondary can use the same field names, after any permission
profile and denials. It still runs through the dedicated endpoint and
credential selected by the trusted launcher, not through Pi's current model
or login. See [secondary generation settings](secondary.md#configure-model-and-generation-settings)
for compatible registry models, the six-call ceiling, and approval details.

### Verified behavior in Pi

The combined offline Pi fixture runs an approved secondary job under a
named primary with a temporary model override. It verifies the effective
model and sampling for both roles, a denied snapshot, an operator question,
and a final primary request with no tools at its step limit. It also runs
a legacy secondary without generation settings and checks that its
launcher model and provider defaults are unchanged. Private goal text
stays out of both providers' requests and the saved Pi transcript.

After reopening the session, the same primary can continue with its
native model when the override is absent. A different primary cannot
reuse that history. Secondary jobs are in memory: reopening Pi does not
resume a job that was still pending. It must be delegated and approved
again before any provider call.

Scheduled checks and brokered application of secondary proposals are
separate roadmap items. No new permission IDs in this section are accepted.
