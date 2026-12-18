# Instructions

Use instructions to describe how an agent should work: project conventions,
useful commands, and what a finished result looks like. Instructions do not
grant [permissions](permissions.md).

| Where to put them | Who they are for |
| --- | --- |
| Project `AGENTS.md` | Project guidance that Pi loads. |
| `~/.pi/harmony/agents/system/AGENTS.md` | Shared guidance for both Harmony agent roles. |
| `~/.pi/harmony/agents/system/primary-behavior.md` | Harmony primaries. |
| `~/.pi/harmony/agents/system/secondary-behavior.md` | Harmony secondaries. |

Pi normally loads project context files such as `AGENTS.md` even when you
decline project trust, unless context loading is disabled. Treat instructions
from an unfamiliar project as untrusted; they do not authorize an action.

Keep a project file short and specific:

```markdown
# Project instructions

- Keep documentation in English.
- Do not edit generated files.
- Report which checks ran and which did not.
```

A secondary gets its own role guidance and the context sent with its
assignment. Do not assume it sees the primary's conversation. Keep credentials
out of guidance. Use a [skill](skills.md) for a procedure that only applies to
certain tasks.
