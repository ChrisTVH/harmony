# Permissions and operator review

Set permission rules in the trusted launcher via `HARMONY_PERMISSION_RULES`.
Omit it for the default local policy. Rules constrain Harmony operations;
they are not OS permissions, and they cannot bypass tool opt-ins or mandatory
reviews. Restart Pi after editing launch configuration.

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
their own 128-entry cap. Profile names use lowercase ASCII letters,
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

Run `/harmony-permissions` to review and revoke a saved scope. Revocation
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
not reinterpret historical messages as newly authorized content. Future
secondary agents must also start from an independent context, not a
copy of the primary conversation.

Visibility is not authorization: a tool may be shown for one allowed path
and still reject another. Each operation checks the exact resource and
keeps its normal approval requirements. For example, `plan.read` can show
the plan without permitting a replacement; that requires `plan.write`
too. Named profiles never enable the unrestricted Terminal, but can use
the [isolated profile](terminal.md) when the relevant actions allow it.

## Action catalogue

| Action | Resource | Where a decision applies |
| --- | --- | --- |
| `status` | `backend` | Reports backend readiness; requires Allow. |
| `patch.syntax` | `patch` | Parses patch text without opening files; requires Allow. |
| `plan.read` | `branch` | Reads the current branch plan; requires Allow. |
| `plan.write` | `branch` | Replaces the branch plan; requires both plan actions to Allow. |
| `read` | Workspace path | Ancestors must already allow traversal; an exact file and range can be reviewed once. |
| `view` | Workspace path | Independent decision on image data; ordinary read policy still applies. No standing grants. |
| `discover` | Workspace path | Pi can review one exact listing page if read and ancestor permissions already allow access. Recursive search does not prompt. |
| `patch.apply` | Sources, destinations and ancestors | Pi reviews the exact plan. The backend also checks read access to preimages. |
| `terminal.exec` | Exact command | Pi reviews shell, starting directory and options. Named profiles only permit the isolated terminal. |
| `terminal.observe` | Connection-local command session | Determines whether replies can disclose process output. |
| `terminal.input` | Connection-local command session | Pi reviews nonempty input and pipe EOF. |
| `terminal.cancel` | Connection-local command session | Cancellation without observation permission returns status, not output. |
| `web.fetch` | Normalized HTTPS URL | Pi requires exact-destination review before lookup or fetch. |
| `web.search` | Exact trimmed query | Pi requires review before sending to any provider. |
| `delegate` | Secondary agent ID | A named profile and an operator review are required. Secondary snapshots cannot reuse saved read grants. |
| `delegate.propose` | Exact project-root-relative proposal resources | Also requires `delegate`, an opted-in secondary profile, and approval for the task targets. This never grants `patch.apply`. |
| `delegate.review` | Reviewing secondary agent ID | Also requires `delegate`, an opted-in secondary profile, and approval to disclose the exact in-session proposal. |
| `delegate.check` | `json.syntax:<project-root-relative path>` | Requires a JSON-enabled selectable profile, an approved indexed snapshot, and explicit approval for the check. It grants neither reads nor commands by itself. |
| `question` | `operator` | Controls whether a form may be presented. Answers cannot confer any other permission. |

When `HARMONY_READ_ROOT` is configured with a local policy, workspace rules
are relative to that root, including when Pi starts in a subdirectory.
The requested path itself is still relative to the working directory.
See [read](read.md#workspace-boundary) for pathname restrictions.

## `permissions.check`

Submit `action` (string) and `resources` (array<string>) to query a policy
decision. The result is `effect`. This route does not normalize a path for a
specific tool, start a review, or grant access. Use the operation's own
checks for actual enforcement.

```jsonl
{"id":"policy","version":1,"operation":"permissions.check","params":{"action":"question","resources":["operator"]}}
```

## `permissions.primary`

Takes no arguments and returns `profile` (a name or null) and `actions`
(the policy action IDs that may be available). Scoped patterns are resolved
only when the tool knows the actual resource. A request cannot select or
change the profile.

## `permissions.delegation_scope`

Takes no arguments. Requires Linux, a named policy, and a real working
directory inside the launcher's designated project, even for jobs without
snapshots. Returns the canonical `root` and `cwd` and their directory
identities, each encoded as decimal device/inode pairs. Pi pins these
values across approvals, provider calls, and textual review. This is a
scope check, not permission to read live files or perform mutations.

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
File and [directory-page approvals](discovery.md#review-one-directory-page) bind the specific requested data and the selected model
destination; see [read delivery](read.md#reviewed-delivery) for what is and
is not retained. Terminal and patch trust limits are independent of Pi's
dialogue and tool catalogue.
