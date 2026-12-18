# Architecture

Pi hosts the terminal and model interaction. Harmony's Pi package adapts
those interfaces to Harmony's tools and agent workflows. The Rust backend
accepts newline-delimited JSON (JSONL) and does not depend on Pi.

~~~text
Operator → Pi → model provider
           │
           ├─ Pi-managed MCP
           └─ pi-harmony → JSONL → Harmony CLI
                                   ├─ Core: shared contracts and policy
                                   ├─ Tools: operation-specific logic
                                   └─ Storage: local preferences and records
~~~

The arrows show responsibility at runtime, not Rust crate dependencies.
The tables and walkthroughs use the refactored `pi-harmony/` paths; older
revisions use `pi-package/` and may organize files differently.

| Area | Owns | Does not own |
| --- | --- | --- |
| [Pi package entry](../../../pi-harmony/index.ts) [and adapters](../../../pi-harmony/extensions) | Registration, Pi events, and wiring. | Operation logic or policy rules. |
| [Pi feature code](../../../pi-harmony/src) | Agent workflows, operator review, transport, and checks before delivery. | Native Pi provider or MCP connection management. |
| [TUI](../../../pi-harmony/src/tui) | Screens, widgets, and result rendering. | Permission decisions, transport, storage, or delivery to models. |
| [CLI](../../../crates/cli) | Framing, capability registration, routing, and connection lifetime. | The implementation of each tool. |
| [Core](../../../crates/core) | Shared wire types, errors, workspace boundaries, and permission decisions. | Pi adapters or tool-specific workflows. |
| [Generic](../../../crates/generic) | Small, policy-free utilities used by multiple components. | Dependencies on Core or a tool. |
| [Tools](../../../crates/tools) | Each operation's contract, argument validation, and implementation. | Dependencies on sibling tools, the CLI, or Pi. |
| [Storage](../../../crates/storage) | TOML preferences, separate SQLite stores for Memory and Knowledge, and the private Web Search provider key file. | Pi session transcripts or Secret's interactive credential handling. |

Keep private operator operations separate from the public JSONL registry.
Put reusable feature logic under `src/`, not in the extension that registers
it. Source modules do not import extensions. Preserve registration order
[and keep Status](../../../pi-harmony/extensions/status.ts) loadable on its
own.

Follow a [Read request](request-lifecycle.md) to see these boundaries at
work. See the [repository rules](../../../AGENTS.md) before moving code.
