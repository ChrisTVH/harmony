# Policy operations

Query the policy selected by the trusted launcher. These routes do not
grant access. See [launcher configuration](../../user/reference/permissions.md) for rules.

- [`permissions.check`](#permissionscheck)
- [`permissions.primary`](#permissionsprimary)
- [`permissions.profile_exists`](#permissionsprofile_exists)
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

Without `params`, returns `profile` (a name or null) and `actions`
(the policy action IDs that may be available). With `params: { "mcp_tools": [...] }`,
checks up to 128 exact MCP tool names and returns the permitted names as
`{ "mcp_allowed": [...] }`. The names must be no more than 128 ASCII bytes
and can use letters, digits, underscores, and hyphens. They must start with
`mcp__` or be one of `list_mcp_resources`, `list_mcp_resource_templates`,
or `read_mcp_resource`. The result describes the current named launcher
profile; it neither selects a profile nor grants a call. Pi checks the exact
name again before invocation.

## `permissions.profile_exists`

Check one profile in the named launcher policy. Returns `exists` as a
boolean. An unnamed launcher policy always returns false. This route
neither selects the profile nor grants any operation.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `profile` | string | yes | — | Name of the profile to look up in the launch policy. |

## `permissions.delegation_scope`

Takes no arguments. Requires Linux, a named policy, and a real working
directory inside the launcher's designated project, even for jobs without
snapshots. Returns the canonical `root` and `cwd` and their directory
identities, each encoded as decimal device/inode pairs. Pi pins these
values across approvals, provider calls, and textual review. This is a
scope check, not permission to read live files or perform mutations.
