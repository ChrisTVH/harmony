# Models

Pi manages the model that answers. Harmony does not add model providers.

1. Run `/login` if you have not connected a [provider](providers.md).
2. Run `/model` to pick a model you can use. In the picker, `Ctrl+S` sets it
   as the default for new sessions.
3. Run `/thinking` to change the effort on models that support it. The options
   depend on the model, and higher effort can take longer.

A Harmony agent can specify its own choices. See [Agents](agents.md) for what
happens when a secondary leaves those choices blank. If a model is missing,
check the provider sign-in first.

[Pi's model guide](https://docs.pi.dev/latest/models)
