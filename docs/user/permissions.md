# Permissions

Harmony checks both the requested action and what it would affect. Seeing a
tool does not mean that every use of it is allowed.

| Decision | What happens |
| --- | --- |
| Allow | The action can proceed under the current limits. |
| Ask | Review the action, target, and any data it would share before approving. |
| Deny | The action stops. Ask for a narrower scope if it fits your task. |

Approve only this request unless you need the exact same scope again.
A remembered text-read approval can cover new content in the same file and
range for the same recipient, not just the bytes you first reviewed. You can
inspect or remove saved approvals:

```text
/harmony permissions list
/harmony permissions revoke
```

Use `/harmony permissions defaults` to see the current approval behavior and
edit the global defaults.

Saved approvals do not remove mandatory reviews or transfer to child agents.
[Permissive mode](preferences.md) skips routine prompts for project changes,
including deletions, but does not bypass [policy](policies.md). An external
read asks for the exact file and recipient, not folder access.
