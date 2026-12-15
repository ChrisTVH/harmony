# Policy operations

Query the policy selected by the trusted launcher. These routes do not
grant access. See [launcher configuration](../../user/reference/permissions.md) for rules.

- [`permissions.check`](#permissionscheck)
- [`permissions.primary`](#permissionsprimary)
- [`permissions.delegation_scope`](#permissionsdelegation_scope)

## `permissions.check`

Evaluate one policy action against exact resource strings. Returns `effect`
and, for an eligible operator-question scope, optional `standing` metadata.
This route does not normalize resource paths or authorize a tool call.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `action` | string | yes | — | An [action ID](../../user/reference/permissions.md#action-catalogue). |
| `resources` | array<string> | yes | — | Resources to evaluate together; the strictest decision wins. |
| `secondary` | object | no | — | Delegation restriction; optional `profile` names a launcher rule set, optional `deny` adds deny-only `action` and `resource` pairs. Never uses saved primary approvals. |

Omit optional fields instead of passing null.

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
