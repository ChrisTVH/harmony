# Agents and permission reference

This page describes the shared agent file format and the permission IDs
accepted today. Validation of a Markdown file is separate from activation.
[Planned declarations and prompts](#planned-declarations-and-prompts) are
tracked separately and are not accepted configuration yet.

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
secondary may then specify `deny`. `tools` and `model` are not accepted
frontmatter fields. Files must be UTF-8, at most 8 KiB, and regular files
owned by the operator. Symlinks, hard links, and group- or
world-writable files are rejected.

## Primary agent: current declaration

A primary is the agent Pi runs in the operator's conversation. Harmony
currently defines its **permission profile** in the launcher's
`HARMONY_PERMISSION_RULES` JSON. The shared format validator accepts this
definition, but Pi does **not** select it, read it into the primary
prompt, or grant permissions from it yet:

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
for their launcher opt-ins. The [permissions guide](permissions.md#remember-an-operator-approval-in-pi)
describes the exact saved scope and how to revoke it.

## Planned declarations and prompts

**Not implemented.** These items are next after the common format:

- [ ] Select a primary Markdown definition from the trusted launcher
  and use it in Pi. Keep the definition independent of permission rules.
- [ ] Load a global `~/.pi/harmony/AGENTS.md` for shared system guidance
  and a separate behavior prompt for working style. The behavior prompt's
  path and precedence are not yet a configuration contract.
- [ ] Verify prompt composition and safe session boundaries before
  enabling primary definitions: changing agents must not silently adopt
  another profile's conversation, and private goal records must not be
  added to any prompt.

### Planned model and generation settings

**Not implemented.** These options are planned for both roles, after
Harmony can select a primary definition in Pi. Each setting is optional;
defining one does not reset the others.

| Field | Purpose when declared |
| --- | --- |
| `model` | Select a trusted model setup. For a primary, resolve it in Pi's model registry; for a secondary, use only a model authorized for its dedicated provider. |
| `thinking` | Choose the reasoning effort. Resolve supported levels for the selected model; do not silently apply a different level. |
| `temperature` | Override temperature only on a model and adapter that support it. |
| `top_p` | Override nucleus sampling only on a model and adapter that support it. |
| `max_steps` | Cap logical model calls for the turn or secondary job, not tool calls, output tokens, or transport retries. It cannot raise a hard safety limit. |

If omitted, a primary keeps Pi's normal model and effort resolution,
model/provider sampling defaults, and native turn behavior. A secondary
currently uses a separate chat-completions client. It has no implicit
access to the primary's saved model selection, login, or history. An
omission must preserve the defaults of that dedicated route, including
its configured model and six-call safety limit, unless an equivalent Pi
setting can be resolved safely for the same approved provider. Do not
send invented sampling defaults. Any requested option that the active
model cannot honor must be reported instead of ignored silently.

Model and generation settings never grant permissions. Changing a
secondary model changes the recipient shown for operator approval.

Scheduled checks and brokered application of secondary proposals are
separate roadmap items. No new permission IDs in this section are accepted.
