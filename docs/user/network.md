# Network

Pi connects to model providers. Keep the defaults unless your network
requires a proxy or requests keep failing.

| If you need to… | Use |
| --- | --- |
| Skip Pi's automatic model catalog and version checks | `pi --offline` |
| Set a proxy for Pi-managed HTTP requests | `httpProxy` in `~/.pi/agent/settings.json`. |
| Investigate repeated timeouts | Check that the provider is reachable, then review Pi's retry settings. |

`--offline` is not a firewall. Model requests, enabled MCP servers, and tools
may still use the network. Harmony's [permissions](permissions.md) apply
separately to its tools.

[Pi's settings reference](https://docs.pi.dev/latest/settings)
