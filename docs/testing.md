# Verify Harmony offline

Run these commands from the repository root. Cargo's offline mode requires
the dependencies to be available in its local cache.

```sh
cargo fmt --all --check
cargo test --workspace --locked --offline
cargo clippy --workspace --all-targets --locked --offline -- -D warnings
bun test pi-package/tests/suite.test.ts
```

The Bun entry point also works as `bun run test` from `pi-package`.
Without `HARMONY_PI_CLI`, Bun runs the unit tests and reports the Pi
integrations as skipped, not passed.

## Exercise the real Pi adapter

```sh
cargo build --locked --offline -p harmony --bin harmony --example websearch_fixture
HARMONY_PI_CLI="$(command -v pi)" bun test pi-package/tests/suite.test.ts
```

Point `HARMONY_PI_CLI` at base Pi's CLI executable or its JavaScript entry
point. The suite uses isolated workspaces, an offline Rust search fixture,
and local mock model providers; it does not need a provider key or call a
live model. The Linux PDF tests require `/usr/bin/bwrap`, working user
namespaces, and `pdfinfo`, `pdftotext`, and `pdftoppm` in `/usr/bin`.

| Override | Default | Purpose |
| --- | --- | --- |
| `HARMONY_BIN` | `target/debug/harmony` | Backend used by the integration suite. |
| `HARMONY_WEBSEARCH_FIXTURE_BIN` | `target/debug/examples/websearch_fixture` | Offline fixture executable for search. |

Filter by test name with Bun's `-t`. For example:

```sh
HARMONY_PI_CLI="$(command -v pi)" bun test pi-package/tests/suite.test.ts -t "Pi offline smoke: web search"
```

## Place new tests

Add pure adapter cases under `pi-package/tests/unit/`, and subprocess or
protocol cases under `integration/`, grouped by feature. Import test
declarations once from `suite.test.ts`. Pi-loaded `*-pi.ts` files live beside
the scenario that loads them; reusable data belongs in `fixtures/`.

Keep Rust unit tests in their owning crate and public CLI contract tests
under `crates/cli/tests/`. Put standalone Rust test binaries under
`crates/cli/examples/fixtures/` and register each as a Cargo example, not
an installed command. Test observable outcomes, not help-text wording.
