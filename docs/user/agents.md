# Agents

The **primary** is the agent you talk to. It can give a focused task to a
configured **secondary**, review the result, and report back to you.

| Mode | Use it when |
| --- | --- |
| Normal (default) | One primary can manage the job, with or without secondaries. |
| Pyramidal (opt-in) | A root primary needs to coordinate separate branches led by child primaries. |

```text
Normal:     You → Primary → Secondary
Pyramidal:  You → Root primary → Child primary → Secondary
```

A direct prompt assignment from a saved primary can start a child session that
the primary can reopen. Not every one-off task is saved. The child receives the
assignment, not the primary's full conversation. It does not inherit saved
approvals or gain access to the primary's Memory or Secret.

If a secondary leaves its model or thinking level unspecified, the new child
can use the primary's active choice for that setting. Changing the primary
later does not switch the choices already saved for that child. The direct
assignment and any explicitly shared evidence go to the configured secondary
destination, not automatically through the primary's Pi sign-in.

Try: “Ask a secondary to find broken links in the docs. Don't edit anything.”
Review the assignment and the information it will share before approving it.
See [Permissions](permissions.md) for access limits.

## Define a secondary

Create `~/.pi/harmony/agents/reviewer.md`:

```markdown
---
role: secondary
name: Reviewer
description: Review documentation without changing files.
---

Check links and report what needs fixing.
```

This defines what the agent does. It does not grant access or enable
delegation on its own. If the secondary does not appear, check that the
launcher has an endpoint and a matching secondary profile enabled.
