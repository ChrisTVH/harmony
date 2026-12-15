# Harmony

Harmony is a Linux-first toolkit for coding agents. A local Rust binary
provides tools over JSON Lines on stdin and stdout. The optional Pi package
adds tool declarations, operator approvals, configurable agents and session
controls. The backend and its protocol work without Pi or a model provider.

## Quick start

From the repository root, with a Rust toolchain that supports edition 2024
and the Linux SQLite shared library (`libsqlite3.so.0`; Memory requires
SQLite 3.37 or newer):

```sh
cargo build --locked -p harmony
printf '%s\n' '{"id":"ready","version":1,"operation":"status"}' \
  | ./target/debug/harmony
```

Expect `ready: true` and `protocol_version: 1` in the response. The status
request runs locally and needs no model account. Replace `status` with
`capabilities` to list the available operation names. The list is not a
permission grant.

To use the tools in Pi, follow the [setup guide](docs/user/guides/setup.md)
to load the package and point it at the matching binary. Start with Pi's
native tools still available. Patch writes, Terminal and outbound web
requests are opt-in; enabling one does not enable the others.

## What Harmony can do

| Workflow | Where to start |
| --- | --- |
| List a directory, find files, search text, or read documents and images | [Workspace tools](docs/user/guides/workspace.md) |
| Preview exact changes and apply the approved patch | [Patch review](docs/user/guides/workspace.md#review-and-apply-a-patch) |
| Run a local command, send input, or stop a background job | [Terminal](docs/user/guides/terminal-guide.md), with distinct trusted and isolated profiles |
| Search for public URLs or read a known HTTPS page | [Web search and fetch](docs/user/guides/web-guide.md) |
| Compose scoped tools in JavaScript, manage jobs, or resume supported checkpoints | [Code Mode](docs/user/guides/codemode.md) |
| Configure a primary agent or delegate read-only work, patch proposals and textual review | [Agent definitions](docs/user/reference/agents.md) and [secondary agents](docs/user/guides/secondary.md) |
| Ask operator questions, track a session checklist, or keep a local goal across sessions | [Questions](docs/user/reference/question.md), [plans](docs/user/reference/plan.md) and [goals](docs/user/guides/persistent-goals.md) |
| Save an explicit preference and choose when to share it with a primary | [Local Memory](docs/user/guides/memory.md) |

The [permission reference](docs/user/reference/permissions.md) explains
what can run, what must be reviewed and which approvals can be saved.
A secondary's proposed patch is not permission to apply it.

## Documentation

- [User guide](docs/user/README.md): install, configure and operate Harmony.
- [Developer guide](docs/developer/README.md): [architecture](docs/developer/design/architecture.md),
  [JSONL v1](docs/developer/reference/protocol.md), [offline tests](docs/developer/guides/testing.md)
  and [roadmap](docs/developer/roadmap.md).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
