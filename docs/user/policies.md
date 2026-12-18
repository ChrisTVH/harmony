# Policies

A policy is a rule Harmony checks before it acts. For example, you can keep
ordinary reading permissive but require a fresh review before reading one
private report. A prompt or a project instruction cannot change those rules.

```text
Action + target → Matching rules → Allow, Ask, or Deny
```

| Rule type | What it does |
| --- | --- |
| Ordinary rule | Sets the decision for a matching action and target. The last matching ordinary rule wins. |
| `hard_deny` | Blocks the action even if an ordinary rule allows it. |
| `force_ask` | Requires fresh review unless the action is already denied. |
| `no_save` | Prevents a matching request from reusing a saved approval. |

Rules can be set in trusted launch configuration. When an action touches
several targets, the strictest result applies. Harmony's policy does not
replace operating-system isolation or Pi's own controls. See
[Permissions](permissions.md) for what you see at review time.
