# Preferences

Harmony preferences control reviews, optional features, and retention.
In Pi, use `/model` to choose a model, `/thinking` to change its effort, and
`/settings` to select a theme.
In fullscreen mode, the sidebar appears when the terminal is wide and there is
something to show.
To hide it, turn off **Show sidebar on wide terminals** under **Harness** in
`/harmony preferences`.

```text
/harmony preferences show
/harmony preferences mode strict
/harmony preferences mode inherit
```

| Session mode | What it does |
| --- | --- |
| `permissive` | Reduces routine prompts without removing mandatory reviews or workspace limits. This is the default. |
| `strict` | Asks for more reviews. |
| `inherit` | Returns to the configured mode. |

For a lasting change, edit `~/.pi/harmony/preferences.toml`. Keep its
`version` line. For example, update the existing `[features]` section to turn
off Memory while keeping project Knowledge:

```toml
[features]
memory = false
knowledge = true
```

Run `/harmony preferences validate` to check the file, then
`/harmony preferences reload` to read the updated settings.
