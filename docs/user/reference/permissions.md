# Permissions and operator review

Set permission rules in the trusted launcher via `HARMONY_PERMISSION_RULES`.
Omit it for the default local policy. Rules constrain Harmony operations;
they are not OS permissions, and they cannot bypass tool opt-ins or mandatory
reviews. Restart Pi after editing launch configuration.

- [Policy configuration](#policy-configuration)
- [Standing approvals](#standing-grants)
- [Primary tool catalogue](#primary-tool-catalogue-in-pi)
- [Action catalogue](#action-catalogue)
- [Skills and external directories](#skills-and-external-directories)
- [Operator lifecycle](#operator-lifecycle)

## Policy configuration

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `rules` | array<rule> | no | `[]` | First ordinary rule layer. |
| `profiles` | object | no | `{}` | Up to 32 named rule sets. |
| `profile` | string | no | no named profile | Select one configured rule set; unlisted actions default to deny in a named profile. |
| `session` | array<rule> | no | `[]` | Last ordinary layer, supplied only by the launcher. |
| `hard_deny` | array<rule> | no | `[]` | Matching `deny` rules override all layers. |
| `force_ask` | array<rule> | no | `[]` | Matching `ask` rules require a prompt unless already denied. |
| `no_save` | array<rule> | no | `[]` | Matching `deny` entries prevent use of standing grants, not the operation itself. |
| `saved` | array<object> | no | `[]` | Exact grants supplied by the launcher; see below. |

Each rule requires `action`, `resource`, and an `effect` of `allow`,
`ask`, or `deny`. Action patterns are limited to 128 UTF-8 bytes, and
resource patterns to 1,024. Patterns are case-sensitive, match the whole
value, and use `*` for any sequence (including slashes), `?` for one Unicode scalar.
Action patterns must match a known action. Last match wins across
`rules → selected profile → session`; multiple resources resolve to the
strictest decision. Invalid configuration and unknown profiles fail closed.
An invalid action pattern reports its layer and zero-based index.

```json
{
  "rules": [
    {"action":"read","resource":"docs/review.md","effect":"ask"}
  ],
  "hard_deny": [
    {"action":"discover","resource":"private","effect":"deny"},
    {"action":"read","resource":"private","effect":"deny"}
  ]
}
```

Policy JSON is limited to 32 KiB. Global and managed layers together allow
up to 128 rules; each profile, the session layer and saved grants have
their own 128-entry cap. The active combination (global and managed rules,
selected profile, session and applicable saved grants) must not exceed
256 rules. A larger combination returns `invalid_permission_policy`.
Profile names use lowercase ASCII letters,
digits, hyphens or underscores, up to 48 bytes.

### Standing grants

A saved entry uses `project`, `profile`, `action`, and exact `resource`
(no wildcards). The project must be the canonical `HARMONY_READ_ROOT` or,
if none is configured, the working directory. The run must be inside that
project and use the matching named profile. Only `question`, `read` and
`discover` can use a saved grant. Grants only settle `ask` and cannot
override a deny, `force_ask` or `no_save`. Remove an entry and restart to
revoke it.

### Remember an operator approval in Pi

On Linux, a named profile with an eligible `ask` rule can offer
**Always allow this exact scope** at the end of review. Harmony still checks
the current policy and prepares the exact operation before using a grant.
`deny`, `force_ask` and `no_save` take precedence. Approving once or
cancelling does not save a grant.

All grants match the physical workspace, named profile, working directory
and model endpoint. The operation adds the following scope:

| Operation | What stays fixed | What may change |
| --- | --- | --- |
| Text read | File path, line and byte offsets, maximum lines and PDF page | The contents at that path. |
| Directory listing | Directory, cursor and page size | Names returned in that page. No recursion, child access or search is granted. |
| Questions | Permission to open a form for the operator | The questions and choices. Sending answers still requires operator input. |

Visual reads, web requests, patch writes and terminal operations cannot
save an approval. Subsequent reviewed text and listings still go to the
selected model only and are withheld from session history.

Use `/harmony permissions list` to review saved scopes, or
`/harmony permissions revoke` to select and confirm revocation. Revocation
takes effect on the next use without restarting Pi and does not recall
data already delivered. Pi stores these scopes, not file contents or
question answers, in user-private files under `~/.pi/harmony/permissions/`.
This store trusts the local account and does not isolate processes
running as the same user. Launcher-provided `saved` entries are separate
and must still be revoked from the launcher.

## Primary tool catalogue in Pi

The trusted launcher selects the primary profile using the existing
`profile` field. Pi asks the backend for the actions that profile could
perform and filters its active tools to the matching Harmony tools.
It also rejects calls outside the profile, including tool calls replayed
from another loadout. A malformed profile or incompatible backend stops
the run without overwriting the saved tool selection. A launch without a
named profile keeps its existing loadout when the policy is valid.

A named profile starts with a fresh conversation and saves a scope marker.
Resume is allowed only with the same profile, policy and workspace scope.
An older unmarked conversation cannot be adopted by a named profile, and
changing or removing the profile requires a fresh conversation. Pi does
not reinterpret historical messages as newly authorized content.
[Secondary agents](agents.md#secondary-agent-current-frontmatter) start
from an independent context, not a copy of the primary conversation.

Visibility is not authorization: a tool may be shown for one allowed path
and still reject another. Each operation checks the exact resource and
keeps its normal approval requirements. For example, `plan.read` can show
the plan without permitting a replacement; that requires `plan.write`
too. Named profiles never enable the unrestricted Terminal, but can use
the [isolated profile](../../developer/reference/terminal.md) when the relevant actions allow it.

## Action catalogue

Risk groups help operators choose controls. They do not change how rules
match, the unnamed defaults, or the mandatory approval for any action.
See [Approval preferences](preferences.md) for options this policy can use.

### Low risk: scoped local state and operator interaction

These actions do not establish authority to reach a new destination or run a command.

| Action | Resource | Unnamed default | What it authorizes or controls |
| --- | --- | --- | --- |
| `status` | `backend` | `allow` | Read backend readiness; requires Allow. |
| `plan.read` | `branch` | `allow` | Read the current Pi branch checklist; requires Allow. |
| `plan.write` | `branch` | `allow` | Replace the checklist; both plan actions must Allow. |
| `question` | `operator` | `allow` | Open an operator questionnaire; answers do not grant unrelated permissions. |
| `read` | Workspace path | `allow` | Read text or approve an exact range; ancestor traversal must already be allowed. |
| `discover` | Workspace path | `allow` | List, find or grep within the permitted workspace. Only an exact nonrecursive listing page can be interactively approved; find and grep do not prompt. |
| `patch.syntax` | `patch` | `allow` | Parse patch text without filesystem access; requires Allow. |
| `secret.probe` | `local-probe` | `ask` | Run the opt-in offline Secret test. Every use requires submission in the local Pi TUI; no real credentials. |

### Moderate risk: wider reads, inspection and limited operational effects

Scope, recipient and opt-in checks still apply. An authenticated SSH directory listing is a limited operation governed by the high-risk SSH command action.

| Action | Resource | Unnamed default | What it authorizes or controls |
| --- | --- | --- | --- |
| `view` | Workspace path | `allow` | Read image data or a rendered PDF page in addition to Read; no saved visual grants. |
| `skill` | Harmony skill ID | `deny` | Load one local `SKILL.md`; Ask shows the exact instructions before delivery. Does not run scripts or grant any other tool. |
| `external_directory` | Canonical absolute directory | `deny` | Gate the separately opted-in external text reader. The exact file also needs Read eligibility and operator review. It does not expand ordinary workspace access. |
| `terminal.observe` | Connection-local terminal session ID | `allow` | Read output and status through the observation path; requires Allow. |
| `terminal.cancel` | Connection-local terminal session ID | `allow` | Cancel the session; it does not grant access to its output. |
| `delegate.propose` | Exact project-root-relative proposal paths | `ask` | Allow an inert proposal for those targets, including both move paths and any missing parents that may be created. Requires a profile opt-in and `patch.syntax`. |
| `delegate.check` | `json.syntax:<project-root-relative path>` | `ask` | Validate an approved indexed JSON snapshot. No text is disclosed unless explicitly approved separately. |
| `mcp.call` | Pi native MCP tool names (e.g. `mcp__docs__*`) | `deny` outside the stock launcher profile | Permit direct primary calls without an approval prompt. A custom profile must allow the matching name; no MCP access for Harmony Code Mode or secondaries. |
| `knowledge.cleanup` | `archive`, `restore` | `deny` | Allow operator-only archive browsing, cleanup and restoration in the opt-in Pi pilot. Changes require confirmation and do not bypass record permissions. |

### High risk: writes, remote effects, credentials and delegation

These actions can send data to another recipient, modify files, run commands, or authorize a new external session.

| Action | Resource | Unnamed default | What it authorizes or controls |
| --- | --- | --- | --- |
| `patch.apply` | Source and destination paths, including ancestors | `ask` | Review and apply an exact plan in an opted-in workspace; Read policy still applies to existing contents used by the plan. |
| `terminal.exec` | Exact command text | `ask` | Review and start a local command. A named profile can use only the isolated Terminal mode. |
| `terminal.input` | Connection-local terminal session ID | `ask` | Review input or pipe EOF; the operation also needs observation permission. |
| `web.search` | Exact trimmed query | `ask` | Approve sending a query to the reviewed provider. |
| `web.fetch` | Canonical HTTPS URL | `ask` | Approve the exact destination before network access; no saved grants. |
| `delegate` | Secondary ID | `ask` | Approve a specific read-only job; requires a named primary profile. |
| `delegate.review` | Reviewer secondary ID | `ask` | Review a specific sealed proposal; requires a profile opt-in and explicit approval to disclose it. |
| `secret.api` | `target::POST https://endpoint/path` | `deny` | Permit a registered API destination. Pi reviews the request before using the credential bound to the registered profile. A one-shot profile never remembers the value. |
| `secret.ssh` | `user@endpoint#fingerprint` | `deny` | Open an SSH connection through Secret. Requires consent in the local Pi TUI. |
| `secret.ssh.command` | `user@endpoint#fingerprint::command` | `ask` | Authorize commands on the active SSH connection. Initial approval can cover commands and folder listing; later commands use the local rule without re-entering the SSH password. |
| `secret.sudo` | `local::process-list` | `deny` | Run the fixed read-only diagnostic on this computer, after an explicit review and private local sudo prompt. |

Workspace policy resources are relative to the configured project root
when `HARMONY_READ_ROOT` is set. Tool input paths are still relative to
Pi's working directory. Only eligible `read`, `discover` and `question`
approvals can be remembered. See [Skills and external directories](#skills-and-external-directories)
for their launcher opt-ins. A new `harmony_skill` call reads the latest
`SKILL.md`; it does not inject skills into the global prompt. If the file
or permission changes between review and delivery, Harmony withholds it
and requires a new call.
## Skills and external directories

`subagent` and `delegate` are two spellings of the same action. The
resource is the secondary's ID and both spellings match the same
decision, including managed denials. The secondary profile, snapshot
scope, and mandatory review still apply. For `question`, use resource
`operator`; no answer grants another permission.

Enable `HARMONY_SKILLS_ENABLED=1` with a named primary profile to use
`harmony_skill`. Its ID selects exactly
`~/.pi/harmony/agents/skills/<id>/SKILL.md` across projects. Move any
existing skill folders from `~/.pi/harmony/skills/` to this location; the
old path is no longer searched. Only bounded, operator-owned UTF-8
text is loaded. Group- or world-writable directories or files, symlinks,
and hard-linked files are rejected. Allow loads the text for the current
model; Ask shows the exact text and recipient before sending it. It does
not run a script or load other files. This directory is independent
of Pi's native skill discovery: `~/.agents/skills/` and the project's
`.agents/skills/` continue to follow Pi's own settings and trust rules.
If you want to use only Harmony's policy-controlled route, launch Pi
with `--no-skills` to disable automatic native discovery.

In Harmony's Pi editor, type `/skills ` and press Tab to find skills by
name, with their original descriptions and source labels. Press Enter on
`/skills` with no argument to open the selector. `/skills <name> [task]`
uses Pi's native skill flow; `/skills harmony:<id> [task]` asks the model
to call the policy-controlled `harmony_skill` tool. The menu hides Pi's
individual `/skill:<name>` suggestions without changing native discovery,
automatic invocation, or manually typed Pi commands.

Set `HARMONY_EXTERNAL_READ_ROOT` to one **canonical absolute directory**
separate from the configured project. A named policy, explicit project
root, `external_directory` eligibility on that directory, and `read`
eligibility on the absolute file and its directory ancestors up to that
root are required. Use `harmony_read_external` with a relative path
inside that separate root. Pi requires approval for the exact file and
recipient even if both rules say Allow. In permissive mode you can save
an eligible approval for that exact scope. Only regular plain UTF-8 text
files up to 8192 bytes are supported; symlinks, hard links, mount
crossings within the external root, and sensitive paths are refused.
If the reviewed file changes, the read fails instead of using the
earlier approval. Direct JSONL clients must obtain operator consent
between `external.prepare` and `external.read`, on the same connection.
The ticket stays valid while that connection waits for the operator
and is consumed on the first read attempt. Closing the connection, a new
preview, an unrelated request, or an invalid frame discards it.
Nothing enables external writes, Terminal, Read, or discovery outside
their usual scopes unless separately configured through the pilot below.

To try remembering the directory in memory, launch with
`HARMONY_EXTERNAL_DIRECTORY_PILOT=1` and the same external reader setup.
Choose **Read once and remember this directory for this session**. Later
files still need exact review unless they already have their own saved
approval. Neither action grants another operation or changes the active
workspace. Directory consent disappears on session restart, branch or
model change, or directory replacement, and can be cleared explicitly
with `/harmony permissions revoke-directory`. Managed directory rules
that require fresh review or forbid saving prevent remembrance.

The same directory decision applies to the two optional pilot tools. A
remembered directory never skips their exact review:

- With `HARMONY_EXTERNAL_PATCH_TRUSTED=1`, use `harmony_patch_external`
  to update one existing UTF-8 text file. The named policy must already allow
  reading its preimage and permit reviewing `patch.apply` on the external
  path. The dialog shows the exact diff. The pilot cannot create, move,
  delete or update multiple files, and does not run formatters.
- With `HARMONY_EXTERNAL_TERMINAL=1`, use `harmony_run_external` for one
  reviewed command in Bubblewrap, with up to four explicitly selected text
  files and 8 KiB combined. It also requires the relevant `read` rules
  and a separate `terminal.exec` decision on the command. The copies
  appear at `/tmp/harmony/inputs/input-1.txt` through `input-4.txt` in
  request order. The sandbox starts in an empty `/workspace` with
  `/bin/sh` and a four-second command deadline. No input, background
  jobs, network, live project mount, write-back, or fallback to the host
  shell. Output requires `terminal.observe`.

Both are Linux-only, interactive-primary tools. They cannot be invoked in
Code Mode or inherited by a delegated agent.

Start a new Pi session if you enable or change either source scope.
The approval dialog includes a route identifier to distinguish model endpoints
on the same origin without displaying URL paths, queries, or fragments.

Neither source tool saves permission grants or includes its protected
content in reusable history. The launcher selects trusted roots, not
frontmatter or model input. Both actions default to Deny.

## Operator lifecycle

With the full Pi package, protected calls must run alone. Mixed batches
are rejected before any sibling executes. The operator can take as long
as needed while the current turn and branch remain live. Switching
branches, aborting, or closing the session retires the interaction. Denying
policy and cancelling a prompt are different outcomes. Human review has no
countdown; processing deadlines after approval are unchanged. A model change also retires a
pending review. Pi rejects malformed policy decisions and never treats an
invalid stored grant as consent. A reviewed delivery receipt is single-use
on its matching call and model; invalid or repeated receipts do not expose
the approved content.

A JSONL connection is a trusted local interface, not an authenticated API.
A client must obtain genuine consent before using a reviewed route.
File and [directory-page approvals](../../developer/reference/discovery.md#review-one-directory-page) bind the specific requested data and the selected model
destination; see [read delivery](../../developer/reference/read.md#reviewed-delivery) for what is and
is not retained. Terminal and patch trust limits are independent of Pi's
dialogue and tool catalogue.
