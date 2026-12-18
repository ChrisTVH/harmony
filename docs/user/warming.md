# Cache warming

Pi can send an extra request to keep a provider's reusable copy of recent
model input available. This can reduce repeated processing. Warming works only
with eligible models, can count toward usage and cost, and does not add a
message or [compact](compaction.md) the conversation.

| `cacheWarming` | When Pi may refresh |
| --- | --- |
| `"off"` | Never. |
| `"streaming"` | During active runs only. |
| `"idle"` (default) | During active runs and for up to 30 minutes between runs. |

To turn it off, set `"cacheWarming": "off"` in your user-level
`~/.pi/agent/settings.json`. Use `/session stats` in Harmony
(`/session` in plain Pi) to see warming status. Harmony can stop a refresh
that would resend restricted material.

[Pi's settings reference](https://docs.pi.dev/latest/settings)
