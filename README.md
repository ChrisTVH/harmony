# Harmony

Harmony is a Rust backend for tools used by coding agents. It runs as one
local binary and speaks JSON Lines over stdin and stdout. The optional Pi
package adds tool declarations, operator dialogs, and result presentation.
Neither the Rust backend nor its protocol depends on Pi or a model provider.

## Try it locally

From the repository root, with a Rust toolchain supporting edition 2024:

```sh
cargo build --locked -p harmony
printf '%s\n' '{"id":"ready","version":1,"operation":"status"}' \
  | ./target/debug/harmony
```

The reply reports `ready: true` and protocol version 1. This check does not
send a network request or require a model account. Use `capabilities` instead
of `status` to discover operation names; a listed operation is not a grant.

## Use it in Pi

Follow [the Pi setup guide](docs/setup.md) to load the package, select the
matching binary, and keep native tools available while trying Harmony.
Filesystem discovery, file reading, patch writes, and terminal execution
target Linux. Patch writes, terminal execution, and outbound web access
require separate opt-ins. Terminal has distinct trusted and isolated modes.

| Task | Reference |
| --- | --- |
| List directories and find files or matching lines | [Workspace discovery](docs/discovery.md) |
| Read text or document pages, or attach an image | [File reading](docs/read.md) |
| Check a patch or review and apply an exact edit | [Patches](docs/patch.md) |
| Run local commands, poll output or send input | [Terminal](docs/terminal.md) |
| Discover public URLs or read a known HTTPS URL | [Web search](docs/websearch.md), [Web fetch](docs/webfetch.md) |
| Ask the operator questions or track a branch checklist | [Questions](docs/question.md), [Session plan](docs/plan.md) |
| Keep an objective across Pi sessions | [Private local goals](docs/persistent-goals.md) |
| Delegate read-only analysis | [Secondary agents](docs/secondary.md) |
| Declare agents and look up all permission IDs | [Agent and permission reference](docs/agents.md) |
| Configure rules and understand what approval covers | [Permissions](docs/permissions.md) |

## Develop Harmony

Start with the [architecture](docs/architecture.md) and the
[JSONL v1 contract](docs/protocol.md). The [verification guide](docs/testing.md)
covers offline Rust and Pi tests. See the [roadmap](docs/roadmap.md) for the
work that remains outside the current tool set.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
