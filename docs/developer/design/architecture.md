# Architecture

Harmony separates tool execution from the agent host. The Rust CLI owns the
wire contract; Pi owns model-facing declarations and operator interaction.
A different client can substitute for Pi without rewriting the tools.

```text
Pi extensions ──► Pi JSONL transport ──► Harmony CLI ──► Tool crate
Other trusted clients ────────────────────────┘             │
                                              core policy ◄─┤
                                         generic helpers ◄──┘
```

## Ownership

| Location | Responsibility |
| --- | --- |
| `crates/cli/src/main.rs` and `operator/` | Select the public tool stream or a launcher-selected private process mode. Keep native Secret and Memory protocols separate from the tool registry. |
| `crates/cli/src/protocol/` | Frame bounded JSONL and serve either a persistent tool stream or a single private operator request. |
| `crates/cli/src/tools/` | Own connection state and review lifetimes; use the same ordered registry for dispatch and capability discovery. |
| `crates/cli/src/project_scope.rs` | Launcher-selected project scope and delegation attestation, shared by tool dispatch and operator goals. |
| `crates/core/` | Wire types, structured errors, common workspace restrictions, ordered permission decisions, and trusted launch policy. |
| `crates/storage/src/preferences/` | Operator TOML schema, private file access, and diagnostics. Independent of SQLite. |
| `crates/storage/src/templates/` | Bundled TOML templates for first-run preferences and manual WebSearch key setup. Never contains operator values. |
| `crates/storage/src/memory/` and `knowledge/` | Separate private SQLite stores for operator Memory and project Knowledge. Share connection and record primitives in `engine/`, independently of TOML. |
| `crates/tools/memory/` | Closed catalogue of operator-stated preferences, atomic revision-checked capture, bounded current-state documents, and a transactional index read without topic bodies. Not a workspace JSONL operation. |
| `crates/generic/` | Reusable infrastructure without policy: bounded I/O, encoding, Linux descriptor reopening, and short-lived subprocess capture. |
| `crates/tools/<name>/` | One tool family per crate; the request contract, data access and tool behavior stay with the owner. |
| `pi-package/index.ts` | Package entry point. Composes extensions and registers one operator command. |
| `pi-package/extensions/` | Pi adapters grouped under `host/`, `agents/` and `tools/`. `status.ts` remains a standalone entry point. |
| `pi-package/src/commands/` | Operator-only subcommand routing and argument completion. |
| `pi-package/src/transport/` | One-shot and session-based JSONL clients with their respective process lifetimes. |
| `pi-package/src/interaction/` | Operator prompts, review pages, cancellation and session ownership. |
| `pi-package/src/agents/` | Agent definitions and primary lifecycle; `delegation/` owns secondary jobs, and `coordination/` owns pyramidal orchestration. |
| `pi-package/src/web/` | Search and fetch contracts sit in `search/` and `fetch/`; request planning, evidence and provenance are shared. |
| `pi-package/src/secret/` | Shared broker and review contracts, with separate `http/`, `ssh/`, `sudo/` and `probe/` flows. |
| `pi-package/src/tui/` | Pi UI adapter, reusable components, screens, widgets and renderers. Tool policy and lifetimes stay outside presentation. |

Tool crates do not depend on each other, on the CLI, or on Pi. Generic
infrastructure does not depend on core or decide permissions. Extract a
shared helper only when at least two callers need the same contract.
For example, PDF conversion and Rust formatting share bounded subprocess
capture, but terminal PTYs and persistent sessions have different needs.


## Memory statement integrity

An approved statement is stored as a canonical field, value, Pi source and
UTC day. Storage assigns the revision before encoding the row. Memory binds
the canonical tuple and that exact revision with a domain-separated SHA-256
seal. The seal stays in the SQLite record and is not returned by the operator
protocol or sent to the model. It detects inconsistencies and corruption;
it is not authentication against someone who can rewrite the user's database.

Existing typed records with an explicit supported Pi source remain readable
as legacy records. A reviewed change replaces the legacy record atomically
with a sealed one. Missing provenance, an unsupported source, duplicate
active keys, or an invalid seal is withheld rather than silently promoted
to a user statement. A failed verification does not repair or erase a row.
The topic index remains a separate metadata view; opening or compacting a
topic validates its current statements.

Project-scoped preferences and free-form documents are separate decisions. See the
[Memory admission and project overrides](memory-expansion.md).

## Pi feature boundaries

Keep extension entry points stable. Register tools and lifecycle hooks in
`extensions/`; keep schemas, state and feature operations in their owner
under `src/`. Secondary delegation keeps its model-facing contract,
snapshots and transcript rules in `src/agents/delegation/`. Terminal owns its
transcript rules in `src/terminal/`. Both use the shared restricted delivery
mechanism without sharing their transcript policies.

Memory, Secondary and Terminal keep session state and handlers in their
feature `runtime.ts` modules under `src/`. Their adapters wire those handlers
into Pi in registration order. The runtime modules do not import extensions.

Code Mode has separate owners for its distinct execution and persistence paths:

| Location under `src/codemode/` | Responsibility |
| --- | --- |
| Root modules | Source budget, callable tool policy, broker and normal script execution. |
| `jobs/` | Foreground handoff, live jobs, status-only recovery, and Pi job controls. |
| `continuations/` | Checkpointed execution, detached workers, and receipt delivery. |
| `repl/` | Data and lexical cells, their scoped state, and Pi cell dispatch. |
| `checkpoints/` | Shared safe storage and QuickJS checkpoint primitives. |
| `effects/` | Separately approved Patch, Terminal, Web and secondary requests; not generic interpreter capabilities. |

## Connections and sensitive operations

The ordinary Pi adapter starts one backend for a stateless request.
A continued image or fetch keeps a connection for that call, and terminal
keeps one while working in a Pi session branch. The backend is not a daemon
and connection-local state cannot be resumed in a new process.

Permission rules are screened at the backend where the resource is resolved.
Pi presents exact review data and keeps answers tied to the active turn.
A direct client must obtain human approval before calling the corresponding
effect route. The [permission reference](../../user/reference/permissions.md) identifies what
is enforced and where OS isolation still does not exist.

`read` separates request validation, approval state, file access and format
handling. `patch` separates grammar, a read-only plan, diff review and actual
mutation. Syntax inspection is not a dry run, and an approved plan is not
a transaction across multiple files. See [patches](../reference/patch.md) for failure
and recovery semantics.

## Add a tool

1. Implement and test the operation in its owning crate. Keep host-specific
   labels and dialogs out of Rust.
2. Register it in the CLI operation table, including its capability label and
   the real policy check at the operation boundary.
3. Add a thin Pi adapter if the host should expose it. Test the backend
   through the public contract and the adapter through
   [the shared suite](../guides/testing.md).

See [Secondary agent sessions](secondary-agents.md) for the shared-catalogue
and direct-prompt design.
