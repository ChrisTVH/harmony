# Architecture

Harmony is a Rust tool backend with a versioned JSONL boundary. Pi is a client,
not a runtime dependency. The model provider belongs to the host application:
changing models or replacing Pi does not change how Harmony executes a tool.

```text
Pi extensions ──> shared process client ── JSONL ──> harmony binary
Other clients ──────────────────────────── JSONL ──>       │
                                                    framing + router
                                                          │
                                                status / websearch crates
                                                          │
                                               policy ──> REST providers
```

## Responsibilities

| Location | Owns | Does not own |
| --- | --- | --- |
| `crates/core/src/lib.rs` | JSONL v1 envelope types, capability metadata, and shared error shape | Stdio, provider policy, model integration |
| `crates/cli/src/main.rs` | Process setup and wiring of stdin, stdout, and the production search service | Tool behavior |
| `crates/cli/src/jsonl.rs` | Bounded framing, envelope decoding, response serialization, and flushing | Operation names or provider decisions |
| `crates/cli/src/router.rs` | Version checks and a single table for dispatch and discovery | Search configuration, HTTP, and rendering |
| `crates/tools/status/` | Local status operation | Network probes |
| `crates/tools/websearch/src/config.rs` | Environment configuration and provider eligibility | Dispatch or network calls |
| `crates/tools/websearch/src/search.rs` | Query validation, provider selection, time budgets, and fallback | HTTP details or client UX |
| `crates/tools/websearch/src/model.rs` and `error.rs` | Search request/result types and public error mapping | Provider-specific payloads |
| `crates/tools/websearch/src/providers/` and `http.rs` | Provider payloads, normalization, credentials and bounded HTTP I/O | Fallback decisions |
| `pi-package/src/client.ts` | Child lifecycle, cancellation and response envelope validation | Provider selection or tool-specific rendering |
| `pi-package/extensions/` | Pi schemas, tool registration, result validation and rendering | Policy or HTTP |

Rust dependencies point from the CLI to the tool crates and the shared
contract. Tools never depend on the CLI, Pi, or each other. The core crate is
not a home for tool-specific behavior. Share further infrastructure only
when more than one tool needs the same contract or behavior.

## Trust and compatibility

- The operator controls network availability and TinyFish cost opt-in in the
  backend. Discovery metadata is not authorization. A model cannot set
  credentials, alter endpoints, or override that policy.
- Provider responses are untrusted content. The REST adapters normalize and
  bound them; Pi renders excerpts and links without opening them.
- JSONL v1 is the client boundary. Keep operation names, response shapes and
  error codes stable within v1. New tools add operations, not changes to
  existing ones. See the [JSONL reference](../README.md#jsonl-v1-reference).
- The backend processes requests sequentially. Pi currently starts one process
  per call. No persistent service, global registry, or cross-call state is
  required for status or search.

## Add a tool

1. Put its input types, behavior, and infrastructure in `crates/tools/<name>/`.
2. Add its dependency to the workspace and wire its capabilities and handlers
   into the CLI operation table. Discovery then uses the same definitions.
3. Test behavior with local fixtures, and test the public JSONL contract
   through the binary. The offline Pi fixture uses the same JSONL entry point
   as the production binary, with only the search provider replaced.
4. Add a thin adapter in `pi-package/extensions/` if Pi should expose it.
   Keep Pi-specific labels, schemas and rendering there.
