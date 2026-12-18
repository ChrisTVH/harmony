# Web search

Use Web Search to find sources. Use Web Fetch when you already have a public
HTTPS address. These tools are separate from the [model providers](providers.md)
you configure in Pi.

| If you want to… | Ask Harmony to… |
| --- | --- |
| Find sources | “Find the official documentation for Git worktrees.” |
| Read a known page | “Summarize the examples at https://git-scm.com/docs/git-worktree.” |

Harmony supports Exa, Firecrawl, Parallel, Tavily, and TinyFish. Search needs
an enabled provider. For providers that require a key, initialize the private
settings file and edit it outside the conversation:

```sh
harmony --operator-init-websearch-keys
```

The file is `~/.pi/harmony/websearch-keys.toml`. Do not paste keys into chat
or commit the file. A separately configured Codex fallback is optional and
requires review before use; it is not the model selected in Pi.

Search sends your query to a service. Leave out private project details and
credentials, and check the original source before relying on a result.
