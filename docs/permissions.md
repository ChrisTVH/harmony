# Permissions and operator interactions

Harmony evaluates trusted-launcher rules in Rust. File and discovery
handlers check the paths they actually open or expose; patch, terminal and
web handlers check the resources they will act on. Pi owns the live
approval dialog. Existing workspace checks, tool opt-ins, DNS/TLS
validation and exact mutation reviews remain in place.

This is not an OS sandbox or an agent delegation runtime. JSONL connections
are trusted local clients. A caller that starts a reviewed operation must
obtain real operator consent itself; `permissions.check` is a query, not an
authorization token. Do not expose such a connection to an untrusted caller.

## Configure the primary Pi session

Build the binary and launch the full Harmony Pi package from the checkout:

    cargo build --locked
    HARMONY_BIN="$PWD/target/debug/harmony" \
      HARMONY_ORCHESTRATION_ENABLED=1 \
      HARMONY_PERMISSION_RULES='{"rules":[{"action":"question","resource":"operator","effect":"ask"}]}' \
      pi

Set the policy in the trusted launcher, not in an untrusted project file,
prompt or tool argument. Restart Pi to change the launch configuration.
An incompatible binary is refused before gated tools run. Terminal
additionally checks that its review lifetime matches Pi's untimed dialog.

### Ordering and named profiles

`rules`, the selected entry under `profiles`, and `session` are ordered
layers. The last matching rule wins; multiple resources resolve to the
strictest effect. `hard_deny` always blocks. `force_ask` cannot grant access;
it turns otherwise allowed activity into an approval request. `no_save`
confines an existing decision to its configured policy and ignores matching
stored grants. The effects of rules in those three layers must respectively
be `deny`, `ask` and `deny`.

A named `profile` denies unlisted operations by default. An unknown
profile, invalid configuration or action pattern that matches no supported
action fails closed. The action diagnostic gives the policy layer and
zero-based rule index. Without a named profile,
the original defaults and mandatory tool reviews are preserved. Profile
and session rules are launch settings controlled by the operator; a tool
request cannot select a different actor or change rules.

```json
{
  "profile": "primary",
  "profiles": {
    "primary": [
      { "action": "read", "resource": "*", "effect": "allow" },
      { "action": "discover", "resource": "*", "effect": "allow" },
      { "action": "question", "resource": "operator", "effect": "ask" }
    ]
  },
  "hard_deny": [
    { "action": "read", "resource": "private", "effect": "deny" }
  ]
}
```

Match a whole value: `*` matches a sequence, including separators, and
`?` matches one Unicode scalar. Rules are case-sensitive. OpenCode action
names, shell pattern normalization and platform path rules are **not**
imported automatically.

### Saved grants

The operator can retain exact grants in the launch configuration's
`saved` list as `{project, profile, action, resource}`. The project is the
absolute, canonical `HARMONY_READ_ROOT`, or the physical working directory
if no root is configured. A grant applies only with the matching named
profile and project. Only `question`, `read` and `discover` support saved
grants. They settle an `ask` and cannot override a deny or a managed
`force_ask` or `no_save`. Remove an entry and restart to revoke it.
There is no automatic “Allow always” persistence or approval-management UI.

## Effect boundaries

| Action | What Rust checks | Interactive decision |
| --- | --- | --- |
| `read`, `discover` | Normalized paths and ancestors. Listing/walking omits entries hidden by either policy. If `HARMONY_READ_ROOT` is set with a local policy, paths are relative to that root even from a subdirectory. | An exact text read with `ask` on the file can be approved once. Discovery still fails closed when it would need a prompt. |
| `view` | An independent rule for image attachments and rendered PDF/SVG. Both `read` and `view` are checked for visual content. | An image or page can get an exact review. Named profiles must explicitly allow or ask for `view`; standing grants do not cover it. |
| `patch.apply` | Normalized source, destination and ancestors before planning or applying, plus read policy on preimages. The reviewed plan still has to match before writing. | Always exact approval in Pi. |
| `terminal.exec` | Exact command and trusted backend work directory. Named profiles and conflicting access restrictions disable unrestricted terminal execution; command text matching is not isolation. | Always exact review in Pi. |
| `terminal.observe`, `terminal.input`, `terminal.cancel` | Backend-local terminal session, including observation permission before returning output. Switching the Pi branch closes the previous terminal connection and retires its process IDs. | Nonempty input and closing stdin require approval. An allowed cancel without observation returns status only. |
| `web.fetch`, `web.search` | Canonical URL before DNS/HTTP, or exact trimmed query before a provider call. | Always explicit approval in Pi. |
| `question` | Local policy on the operator interaction, before displaying a validated form. | A rule can deny presentation or require a separate permission dialog. Answers do not authorize operations. |

Recursive discovery fails closed if policy prevents it from consulting the
corresponding ignore rules; it does not silently drop the exclusions.
Listings fail with a limit error if they cannot produce an ordered page
within the time or entry budget.

For an interactive read, Pi shows the workspace, file and text range or
visual page and the selected model and endpoint. The prepared
review contains no file content. Approval is single-use on the same JSONL
connection, with file identity and metadata rechecked before and after
reading. The backend can return the next expected fragment of the same
approved image or rendered page; a different page requires a new review.
Cancellation drops the review. This is not a filesystem snapshot or a
replacement for workspace confinement. Direct JSONL clients must not
call `read.approve` without real operator consent.

Reviewed text and all Harmony visual attachments are delivered from
memory to the verified model's current request. Pi history stores a
receipt rather than the original bytes or excerpts. Later turns cannot
replay the attachment from that receipt. Pi cache warming is stopped for
sessions with a restricted delivery. The model's own responses may still
quote or describe the material.

The Harmony package withholds older file output whose approval provenance
cannot be established instead of forwarding it, and blocks compaction or
branch summaries that would send that old output. This does not rewrite
old session files or remove material already quoted or summarized; use a
new session when changing providers after sensitive work in an older
version. Existing, unreviewed text reads remain ordinary history when
the policy allows them.

## Pause, resume and cancellation

With the full package, a protected tool must be a single top-level call.
A mixed batch is rejected before any sibling executes. The operator can
take as long as needed while the session and turn remain live. Policy
denial is reported separately from cancellation. A cancelled or closed
interaction provides no approval, and late responses do not authorize
another branch. Requests do not survive a restart. Operation deadlines
after approval are unchanged.

See [Questions](question.md) and [Terminal](terminal.md).
