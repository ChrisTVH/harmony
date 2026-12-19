# Harmony repository instructions

These rules govern changes to this repository. This file is not the bundled
Pi guidance in `pi-harmony/assets/guidance/`. See
[Architecture](docs/developer/design/architecture.md) for the ownership map and
[Testing](docs/developer/guides/testing.md) for verification commands.

## Rust backend

- Keep the Rust tool backend independent of Pi and model providers. Keep the
  public JSONL contract usable by other clients. The CLI owns framing, routing,
  connection lifetimes and registration; keep launcher-selected private
  operator protocols separate from the public tool registry.
- Put shared wire types, errors, workspace boundaries and permission decisions
  in `crates/core/`. Put policy-free utilities with real reuse in
  `crates/generic/`; Generic must not depend on Core or any tool.
- Keep each tool's contract, validation and operations in its own crate under
  `crates/tools/`. Tool crates must not depend on sibling tools, the CLI or Pi.
  Split growing modules by responsibility, not just by file size.
- In `crates/storage/`, keep operator TOML preferences, global Memory SQLite
  and per-project Knowledge SQLite separate. Share storage primitives without
  merging their data, access rules or lifecycle. Credentials belong to Secret,
  not to either database, the transcript or a search index.

## Pi package

- Keep `pi-harmony/index.ts` as the composition root. Preserve registration and
  lifecycle hook order, and keep `pi-harmony/extensions/status.ts` directly
  loadable as a standalone Pi extension.
- Group Pi adapters under `extensions/{host,agents,tools}`. Keep registration
  and event wiring there. Put operation logic, validation and state in the
  owning feature under `pi-harmony/src/`. In particular, Memory, Secondary and
  Terminal keep their handlers in their respective `runtime.ts` modules.
  Source modules must not import extensions.
- Keep agent definitions, the primary lifecycle, secondary delegation and
  pyramidal coordination distinct. Own child journals and round checkpoints in
  `pi-harmony/src/sessions/children/`, family operations in `sessions/families/`,
  and standalone retention in `sessions/retention/`. Keep Web search and fetch separate while
  sharing evidence and provenance. Keep Secret's HTTP, SSH, sudo and probe
  flows separate; reuse broker and review contracts, not credentials.
- Keep Pi terminal presentation in `pi-harmony/src/tui/`: host adapter,
  reusable components, screens, widgets and renderers. No permission decisions,
  transport calls, persistence or model delivery in visual components.
  Approval, cancellation and delivery checks stay with the owning flow.

## Documentation

- Read the existing page before editing. In `docs/user/`, preserve its purpose
  and structure; change only what readers need to understand or use the current
  behavior. Do not add sections just to explain a fix. Keep implementation
  details and internal diagnostics in developer docs when needed.

## Refactors and verification

- Use `bun fmt` as the standard formatter for `pi-harmony/`. Format only the
  files changed for the task unless a broader formatting pass was requested.
  From `pi-harmony/`, verify with `bun fmt --check`, `bun lint`, and `bun check`.
  The Pi CI format check must not rewrite files, and builds must not reformat
  sources. Use `cargo fmt` for Rust.
- Separate mechanical moves from logic extraction. Update imports, fixtures,
  docs and bundling references; keep public entry points and wire behavior
  stable unless an intentional contract change is requested.
- Preserve trust boundaries even when sharing helpers: recheck authority where
  an effect starts or protected output is delivered, and keep credentials out
  of model inputs, traces and test output. Use synthetic credentials in tests.
- Verify the affected contracts through their actual entry points. Reuse
  results for unchanged code; rerun the checks that a new change can affect.
