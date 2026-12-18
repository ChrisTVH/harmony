# Providers

A provider gives Pi access to models. Connect to a provider first, then run
`/model` to [pick a model](models.md).

| If you have… | What to do |
| --- | --- |
| A supported subscription | Run `/login` and follow the provider's sign-in steps. |
| A provider API key | Use the provider's key entry in `/login` where offered, or the environment variable listed by Pi. |
| Your own model endpoint | Use Pi's model configuration in `~/.pi/agent/models.json`. |

Use `/logout` to remove a saved sign-in. Do not paste a key into a prompt
or commit it to a project. Pi model providers are separate from Harmony's
[web search providers](web-search.md).

[Pi's provider reference](https://docs.pi.dev/latest/providers)
