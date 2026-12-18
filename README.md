# Harmony

![Harmony](.github/assets/harmony-banner.svg)

Harmony adds workspace tools, project Knowledge, private Memory, and agent
delegation to Pi. Pi hosts the terminal interface; a local Rust backend
handles tool operations and storage.

## Get started

You need:

- Linux with a C compiler, linker, and standard build tools.
- [Rustup](https://rustup.rs/) with the stable Rust toolchain.
- `curl`, `unzip`, and `flock` for setup.
- The SQLite shared library (`libsqlite3.so.0`). Memory needs SQLite 3.37+;
  Project Knowledge needs SQLite 3.42+ with FTS5 support.

From the Harmony checkout:

```sh
./tools/setup.sh
```

Setup installs or updates Bun and the supported Pi version, then runs
`./tools/build.sh`. Use `./tools/setup.sh --help` for uninstall options.

The build script installs the package's locked dependencies,
registers this checkout with Pi, and installs the backend in
`~/.local/bin/harmony`. With Bun and native Pi in `~/.bun/bin`, it also installs
`~/.local/bin/pi` if absent and
updates a launcher it previously installed, keeping a backup. An exact copy
of the current launcher is recognized as well. Unknown files and symlinks
are left alone. Open a new Pi process in your project. If you use Pi
without the Harmony launcher, `HARMONY_BIN="$HOME/.local/bin/harmony" pi`
points the extension at the backend. This is not the launcher setup: native
Pi tools can still be active and are not governed by Harmony tool approvals.
See the [user guide](docs/user/README.md) for what to do next.

## Project Knowledge

![Project Knowledge: notes, tasks, and plans](.github/assets/knowledge-banner.svg)

Keep decisions in Notepad, track tasks and dependencies in Todo, and review
durable revisions in Plan. The store belongs to the project. Agents can pass
exact record IDs and revisions between assignments without sharing an entire
conversation. [Use Project Knowledge](docs/user/tools.md#project-knowledge).

## Local Memory

![Local Memory: operator preferences for the user-facing primary](.github/assets/memory-banner.svg)

Save preferences you explicitly state, such as language or review order.
Memory is private to your operator account and separate from project data.
Only the user-facing primary can receive it, with your consent.
[Use Local Memory](docs/user/tools.md#private-memory-and-secret).

## Normal mode

![Normal mode: one primary and its direct secondaries](.github/assets/normal-banner.svg)

One primary works with you and can delegate bounded assignments to its
configured secondaries. It remains responsible for decisions and the final
result. Normal mode is the default.
[Choose an agent workflow](docs/user/agents.md).

## Pyramidal mode

![Pyramidal mode: the root primary coordinates branches](.github/assets/pyramidal-banner.svg)

An opt-in root primary coordinates independent child assignments. A child
can hand off a bounded task to its configured secondary. The root stays in charge of
the result. Each branch works within its own authority. Saved approvals,
credentials, and private Memory do not flow down the tree.
[Understand pyramidal mode](docs/user/agents.md).

## Documentation

- [User guide](docs/user/README.md): setup, workspace tools, sessions, and configuration.
- [Developer guide](docs/developer/README.md): architecture, concepts, and testing.
- [Repository instructions](AGENTS.md): conventions for contributors.

[Apache License 2.0](LICENSE) · [Notice](NOTICE)
