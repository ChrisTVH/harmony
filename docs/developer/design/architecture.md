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
| `crates/cli/` | Build the service, frame requests and responses, dispatch operations, and publish the same operation table as capabilities. |
| `crates/cli/src/project_scope.rs` | Launcher-selected project scope and delegation attestation, shared by tool dispatch and operator goals. |
| `crates/core/` | Wire types, structured errors, common workspace restrictions, ordered permission decisions, and trusted launch policy. |
| `crates/storage/src/preferences/` | Operator TOML schema, private file access, diagnostics, and the tracked first-run template. Independent of SQLite. |
| `crates/storage/src/database/` | Private SQLite location, connection, and scoped Memory and Knowledge record storage. Independent of the TOML parser. |
| `crates/tools/memory/` | Closed catalogue of operator-stated preferences, atomic revision-checked capture, bounded current-state documents, and a transactional index read without topic bodies. Not a workspace JSONL operation. |
| `crates/generic/` | Reusable infrastructure without policy: bounded I/O, encoding, Linux descriptor reopening, and short-lived subprocess capture. |
| `crates/tools/<name>/` | One tool family per crate; the request contract, data access and tool behavior stay with the owner. |
| `pi-package/index.ts` | Package entry point. Composes extensions and registers one operator command. |
| `pi-package/extensions/` | Feature adapters: tool schemas, presentation and host lifecycle hooks. |
| `pi-package/src/commands/` | Operator-only subcommand routing and argument completion. |
| `pi-package/src/transport/` | One-shot and session-based JSONL clients with their respective process lifetimes. |
| `pi-package/src/interaction/` | Operator prompts, review pages, cancellation and session ownership. |
| `pi-package/src/web/` | Shared display and provenance for external evidence. Feature-specific code stays with the adapter, such as `src/webfetch/`. |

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

## Pi feature boundaries

Keep extension entry points stable. Register tools and lifecycle hooks in
`extensions/`; keep schemas, state and feature operations in their owner
under `src/`. Secondary delegation keeps its model-facing contract,
snapshots and transcript rules in `src/secondary/`. Terminal owns its
transcript rules in `src/terminal/`. Both use the shared restricted delivery
mechanism without sharing their transcript policies.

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
