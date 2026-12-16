# Agents and permission reference

This page describes the shared agent file format. Look up accepted action
IDs in the [permission catalogue](permissions.md#action-catalogue).
[Model and generation settings](#model-and-generation-settings) are optional
for both roles and do not alter their permissions.

An agent definition supplies instructions. The trusted launcher selects
a profile and sets the rules; the backend checks the requested resource.
Neither Markdown nor a model-generated instruction grants access.

- [Common Markdown format](#common-markdown-format)
- [Primary declaration](#primary-agent-current-declaration)
- [Secondary declaration](#secondary-agent-current-frontmatter)
- [Operator guidance](#operator-guidance)
- [Model and generation settings](#model-and-generation-settings)

## Common Markdown format

Agent definitions live in `~/.pi/harmony/agents/<id>.md`. The filename
supplies the ID: 1–48 lowercase ASCII letters, digits or hyphens.
This format is not general YAML. Use the fields in order below and follow
the closing delimiter with a nonempty Markdown body. LF and CRLF are accepted.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `role` | string | yes | — | `primary` or `secondary`. |
| `name` | string | yes | — | Display label, 1–64 UTF-16 code units. |
| `description` | string | yes | — | One-line catalogue description, 1–160 UTF-16 code units. |
| `permission_profile` | string | no | — | Must match the profile assigned by the trusted launcher when declared. |
| `deny` | one-line JSON array | no; secondary only | — | Up to 16 deny-only entries; see [secondary restrictions](#secondary-agent-current-frontmatter). |
| [Generation fields](#model-and-generation-settings) | individual fields | no | provider or Pi defaults | Optional model, thinking, sampling and step limit; appear last. |

Names and descriptions cannot include control or formatting characters.
Unknown and duplicate fields are rejected.

The description explains when to choose the agent. The body contains the
agent's instructions. Neither grants permissions. The primary sees
eligible descriptions in the secondary catalog, never the agent body.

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
`HARMONY_PERMISSION_RULES` JSON. The [Linux launcher](../guides/setup.md#use-harmony-by-default-on-linux)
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

See the [launcher profile catalogue](secondary-profiles.md) for every key
and the [setup guide](../guides/secondary.md) to configure the endpoint
and start a job.

A secondary has an independent context. The named primary policy, the
selected secondary profile, and approval of the specific job all have
to permit the operation. Existing primary approvals do not transfer.
Secondaries cannot access live files, run Terminal, use Web tools, or
delegate again. A proposal or textual review does not authorize a later
write. The opt-in Project Knowledge pilot is separate: an operator can
approve exact records for reading and authorize a subset for writing.
Secondaries may create records or edit their own, but cannot approve,
close, reject, or replace plans, and cannot use personal Memory. See [Project Knowledge](../../developer/design/project-knowledge.md)
for the assignment format.

### Restrict a secondary with a permission profile

An optional `permission_profile` in the Markdown must exactly match the
same field in that agent's entry in the trusted
`HARMONY_SECONDARY_PROFILES` launcher list. The referenced name must exist
in `HARMONY_PERMISSION_RULES.profiles`. Leaving both fields absent preserves
the previous mode; specifying only one or an unknown profile blocks the
secondary. A primary can assert the chosen profile, not select it.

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

Each `deny` entry has exactly `action` and `resource` keys.
A resource is limited to 512 UTF-8 bytes. Actions are `delegate`,
`delegate.propose`, `delegate.review`, `delegate.check`, `patch.syntax`,
`knowledge.read`, `knowledge.write`,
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
listed. Descriptions are required; Markdown instructions are never included.

Harmony verifies the selected definitions again before exposing the catalog
or a worker report to the current primary model. A changed definition
withholds the pending result. Neither result is stored as a reusable tool
result. [Explicitly saved assignments](../guides/secondary.md#reuse-a-completed-secondary)
keep bounded context outside the tool transcript. An entry is not a grant: `start` checks
the requested ID and scope again and requires operator approval for the
specific job even if the policy says Allow.

## Operator guidance

On Linux, Harmony ships the following UTF-8 Markdown prompts. A file
with the same name in `~/.pi/harmony/agents/system/` replaces that prompt, without
changing the other layers. They are plain instructions, not frontmatter.
Move existing overrides from the old Harmony directory together. For
compatibility, Harmony reads the old directory only until the new system
directory exists. An existing system directory never falls back to legacy
files.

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
Harmony rejects symlinks in the guidance path below the operator home,
including the system directory and the guidance filenames.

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

### Secondary

A described secondary can use the same field names, after any permission
profile and denials. It still runs through the dedicated endpoint and
credential selected by the trusted launcher, not through Pi's current model
or login. See [secondary generation settings](../guides/secondary.md#configure-model-and-generation-settings)
for compatible registry models, the six-call ceiling, and approval details.
