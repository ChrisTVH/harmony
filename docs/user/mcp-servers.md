# MCP servers

An MCP server gives Pi tools or information from another service. Pi handles
connections, sign-in, and configuration. Harmony controls which of the
available tools its agents can use.

1. Configure a server you trust under `mcpServers` in
   `~/.pi/agent/mcp.json`. Use `.pi/mcp.json` for trusted project settings,
   and keep secrets out of shared files.
2. Before starting Pi or running `pi mcp list`, review **all enabled servers**.
   Both connect to every enabled server, not just the one you added. This
   starts local server commands with your account's access and contacts
   remote servers. Hiding a tool does not prevent these connections. Use
   `/mcp` in a running session to inspect connection status.
3. With the standard Harmony launcher, expose only the tools the primary needs
   as `direct`. A connected server may have no callable tools if it exposes
   them only through Pi's `codemode` or `tool_search`.

For example, add the following fields to an existing server entry if its
actual tool name is `lookup`:

```json
{
  "exposure": "hidden",
  "toolExposure": {
    "lookup": "direct"
  }
}
```

This changes visibility, not [permission](permissions.md). A tool available to
the primary is not automatically available to a secondary or child primary.
Run `/reload` after editing the file outside Pi.

[Pi's MCP guide](https://docs.pi.dev/latest/mcp)
