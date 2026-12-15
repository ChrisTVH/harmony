# Code Mode parity in Pi

**Decision:** Harmony covers the reviewed workflows below. It is not a
drop-in replacement for OpenCode Code Mode. Keep the pilots opt-in and
do not imply that unlisted tools, global functions, or restart behavior are
compatible.

References: OpenCode checkout `d98c6c183c`
(`packages/core/src/codemode/{tool,job,agents,fetch,bun}.ts`) and Pi checkout
`552ada1ad`. The comparison is against those sources, not the OpenCode
release currently served online.

| Area | Verified Harmony behavior in Pi | Difference from OpenCode |
| --- | --- | --- |
| Read and discovery | QuickJS catalogue, signature lookup, bounded Read/Find/List/Grep, parallel read-only composition, and effective workspace checks. | No general namespaced tool catalogue, Bun file API, or plugin/MCP bridge. |
| Jobs and restart | Foreground-to-background work and cancellation within one Pi process. Reopening recovers ordinary job status only. Named read-only continuations can reconnect to their verified receipts. | No general durable handoff for arbitrary scripts or backend jobs. |
| REPL | Optional JSON state and idle lexical checkpoints; failed work does not overwrite the prior checkpoint. | No cross-engine checkpoint compatibility or general live VM migration. |
| Web | Review one exact search or fetch, or select a fixed batch of up to three. Withhold raw and derived output from the journal. | No arbitrary HTTP requests, caller-supplied headers or redirect chains through a VM global. No request replay after restart. |
| Patch | Review one exact diff, apply outside the VM, and optionally inspect only the saved status after reopening. | No general script-side writes. An uncertain write is not retried or inferred from matching file contents. |
| Terminal | Review one isolated foreground command, with bounded duration and output. Closing the private connection retires the process. | No script-side interactive shell, reusable terminal, background handoff, or reconnection. |
| Secondary analysis and model calls | Reviewed one-shot analysis or text-only inference on an eligible route. Fixed two-stage composition validates reports and asks again before disclosure. | No callable `agent()` or `llm()` globals, script-defined destinations or schemas, automatic retries, or durable child sessions. |
| Worker reuse | A private host handle with two sequential approvals, the same verified scope and unchanged snapshot contents. Tests cover completion, denial, revocation, closure and reopening without recovery. | No script-visible `agent.start()` handle, arbitrary conversation continuations, or retained provider transcript. |

Validation uses the Pi CLI with a loopback provider, physical temporary
workspaces, and the Rust backend where the operation calls for it. These
checks establish the supported Harmony behavior; they do not establish
compatibility with every model, provider, extension, or OpenCode program.
See [Code Mode](codemode.md) for opt-ins and the
[composition contract](codemode-composition.md) for the remaining boundaries.
