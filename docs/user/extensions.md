# Extensions

An extension runs inside Pi and can add tools, commands, or interface features.
Harmony is a Pi package: its extension brings Harmony's tools, agent workflows,
and terminal interface changes into Pi. A local Harmony program handles the
backend tools and storage.

Pi finds personal extensions in `~/.pi/agent/extensions/` and reads
`.pi/extensions/` after you trust the project. The startup resource list shows
what loaded. Use `/reload` after adding a resource; restart Pi if an updated
extension does not reload.

Only load extensions you trust. An extension is executable code and can use
your account's access. A Harmony tool prompt does not make an untrusted
extension safe.

[Pi's extension guide](https://docs.pi.dev/latest/extensions)
