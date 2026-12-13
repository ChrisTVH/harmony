# Architecture

Harmony is a Rust tool backend with a versioned JSONL boundary. Pi is a client,
not a runtime dependency. The model provider belongs to the host application:
changing models or replacing Pi does not change how Harmony executes a tool.

```text
Pi extensions ──> shared process client ── JSONL ──> harmony binary
Other clients ──────────────────────────── JSONL ──>       │
                                                    framing + router
                                                          │
                                                status / websearch / patch / terminal / read
                                                          │
                                               policy ──> REST providers
```

## Responsibilities

| Location | Owns | Does not own |
| --- | --- | --- |
| `crates/generic/` | Protocol-independent bounded I/O, descriptor reopening, byte encoding and short-lived subprocess capture | File authorization, tool-specific limits, user-facing errors or business logic |
| `crates/core/src/lib.rs` | JSONL v1 envelope types, capability metadata, and shared error shape | Stdio, provider policy, model integration |
| `crates/cli/src/main.rs` | Process setup and wiring of stdin, stdout, and the production search service | Tool behavior |
| `crates/cli/src/jsonl.rs` | Bounded framing, envelope decoding, response serialization, and flushing | Operation names or provider decisions |
| `crates/cli/src/router.rs` | Version checks and a single table for dispatch and discovery | Search configuration, HTTP, and rendering |
| `crates/tools/patch/` | Shared grammar, syntax inspection, and opt-in patch application | Pi or model integration and JSONL framing |
| `crates/tools/terminal/` | Linux process and PTY I/O, bounded output, and session lifecycle | Pi operator dialogs or model selection |
| `pi-package/src/jsonl-session.ts` | Shared sequential JSONL connection, unique wire IDs and bounded frames | Terminal approvals or read pagination |
| `crates/tools/read/` | Workspace-confined file opening, text pagination, local PDF extraction, SVG rasterization and bounded image pages | Pi rendering, file edits or directory listing |
| `pi-package/extensions/read.ts` and `pi-package/src/read/` | Numbered text presentation, image assembly and model-aware declaration of the visual tool | Opening workspace files |
| `crates/tools/status/` | Local status operation | Network probes |
| `crates/tools/websearch/src/config.rs` | Environment configuration and provider eligibility | Dispatch or network calls |
| `crates/tools/websearch/src/search.rs` | Query validation, provider selection, time budgets, and fallback | HTTP details or client UX |
| `crates/tools/websearch/src/model.rs` and `error.rs` | Search request/result types and public error mapping | Provider-specific payloads |
| `crates/tools/websearch/src/providers/` and `http.rs` | Provider payloads, normalization, credentials and bounded HTTP I/O | Fallback decisions |
| `pi-package/src/client.ts` | Child lifecycle, cancellation and response envelope validation | Provider selection or tool-specific rendering |
| `pi-package/extensions/` | Pi schemas, tool registration, result validation and rendering | Policy or HTTP |

Rust dependencies point from the CLI to tool crates. Tools may depend on the
`core` wire types and on `generic` infrastructure, but not on the CLI, Pi, or
one another. `generic` does not depend on `core`: it returns bytes, OS handles
and typed infrastructure failures; the caller decides how those map to its
public operation and error codes.

## Shared infrastructure

```text
crates/generic/
├── Cargo.toml                 # Optional process feature
└── src/
    ├── lib.rs                 # Public module boundaries
    ├── encoding.rs            # Lowercase hexadecimal, not digest semantics
    ├── io/
    │   ├── mod.rs
    │   ├── bounded.rs         # Size-limited read and overflow signal
    │   └── descriptor.rs      # Reopen an already inspected Linux descriptor
    └── process/
        ├── mod.rs
        └── capture.rs         # Deadline, capped stdout and child cleanup
```

- `read` and `patch` share bounded reads and descriptor reopening. They retain
  separate path rules, inode checks, mutation requirements and error mapping.
- Poppler and rustfmt share one-shot subprocess capture. Each still chooses
  its own executable, arguments, environment and resource limits. The
  terminal keeps its persistent sessions, PTYs and cancellation semantics.
- Encoding shares only byte-to-hex conversion. Patch approval hashes and image
  revision hashes are defined by their respective tools.
- JSONL framing remains at the transport boundary. The two session-based adapters share a TypeScript frame codec, not a Rust crate
  or identical subprocess cleanup rules.
- Require two concrete callers with the same contract before moving another
  utility into `generic`; do not add a catch-all module.

## Trust and compatibility

- The operator controls network availability and TinyFish cost opt-in in the
  backend. Discovery metadata is not authorization. A model cannot set
  credentials, alter endpoints, or override that policy.
- Provider responses are untrusted content. The REST adapters normalize and
  bound them; Pi renders excerpts and links without opening them.
- JSONL v1 is the client boundary. Keep operation names, response shapes and
  error codes stable within v1. New tools add operations, not changes to
  existing ones. See the [JSONL reference](../README.md#jsonl-v1-reference).
- The backend processes JSONL requests sequentially. Pi starts one process
  per stateless call. Read keeps a backend for one tool call to fetch image
  chunks from the same render. Terminal keeps one backend for the Pi session,
  drains output even between requests, and shuts it down on session end.
  There is no global daemon or cross-session reconnect.

## Add a tool

1. Put its input types, behavior, and infrastructure in `crates/tools/<name>/`.
2. Add its dependency to the workspace and wire its capabilities and handlers
   into the CLI operation table. Discovery then uses the same definitions.
3. Test behavior with local fixtures, and test the public JSONL contract
   through the binary. The offline Pi fixture uses the same JSONL entry point
   as the production binary, with only the search provider replaced.
4. Add a thin adapter in `pi-package/extensions/` if Pi should expose it.
   Keep Pi-specific labels, schemas and rendering there.


## Patch syntax versus application

In OpenCode v2.5.1 (`d98c6c183c72d0f9aa66108721b2a27c04936df2`),
`packages/core/src/tool/plugin/patch.ts` calls the pure `Patch.parse` in
`packages/util/src/patch.ts` as the first step of the mutating `patch` tool.
The parser is independently testable, but that tool does not offer a
syntax-only operation. Resolving files, matching against their contents,
asking for edit permission, and writing are later steps.

Harmony reuses the stricter grammar from the patch candidate and stops
before the filesystem boundary:

| Layer | Responsibility |
| --- | --- |
| `crates/tools/patch/src/grammar.rs` | Shared, dependency-free grammar, parsed directives and source lines. |
| `crates/tools/patch/src/syntax/inspection.rs` | Typed report, operation count limit, and syntax errors. Rust callers can use `harmony_patch::syntax::inspect(&str)` without building a JSONL request. |
| `crates/tools/patch/src/syntax/operation.rs` | Decode `patchText`, publish the capability, and map domain errors into the public contract. |
| `crates/cli/src/jsonl.rs` and Pi's shared process client | Enforce the frame limit for the full request or response, independently of patch syntax. |
| `pi-package/extensions/patch.ts` | Register the tool and present the report or the error line. |

A valid report is not a dry run: paths are raw text and may be absolute,
nonexistent, or otherwise unusable. No workspace, filesystem or write
implementation is wired into this operation.


## Trusted patch application

`crates/tools/patch/src/apply/` shares the grammar with syntax inspection.
`operation.rs` requires a trusted workspace value constructed from backend
startup configuration. The single Pi extension loads the syntax tool by
default and only registers the write tool under the explicit opt-in. The JSONL and Pi boundaries do not accept a workspace path from the
request.

`text.rs` works in memory. `plan.rs` reads bounded snapshots through a
read-only interface. `plan/execute.rs` revalidates preimages, applies the
plan, and reports partial outcomes. Descriptor access and workspace identity
live in `filesystem.rs`, the Linux mutation primitives in
`filesystem/mutation.rs`, and metadata and directory rules in
`filesystem/metadata.rs`.

The implementation refuses POSIX access and default ACLs, unknown filesystem
name rules, and case-folded parents. Distinct bytewise names remain distinct.
These are independent of the trust decision: enabling the route does not
bypass them. Workspace opt-in is not a security boundary against a process
that can relocate an already opened directory or race the final revalidation.

Patch review projects the prepared plan into bounded per-operation diffs and
computes a SHA-256 identifier of the root, original snapshots, and postimages.
Application rebuilds the plan and compares the identifier while holding the
workspace lock, then revalidates original files before writing. Pi owns the
operator dialog; the backend owns the plan and enforcement. Optional rustfmt
runs on the final Rust postimages before they are displayed and approved.
