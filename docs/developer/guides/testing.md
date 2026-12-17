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

## Check the local binary

From the checkout, build with an edition 2024 toolchain and run:

```sh
cargo build --locked -p harmony
printf '%s\n' '{"id":"ready","version":1,"operation":"status"}' \
  | ./target/debug/harmony
```

Expect `ready: true` and protocol version 1. The check does not need a
model account or make a network request at runtime.

## Exercise the real Pi adapter

```sh
cargo build --locked --offline -p harmony --bin harmony --example websearch_fixture
HARMONY_PI_CLI="$(readlink -f "$HOME/.bun/bin/pi")" bun test pi-package/tests/suite.test.ts
```

Point `HARMONY_PI_CLI` at the base Pi JavaScript entry point and keep Bun
on your `PATH`. The example assumes Pi was installed under `~/.bun/bin`;
do not substitute the Harmony shell launcher. The suite uses isolated workspaces, an offline Rust search fixture,
and local mock model providers; it does not need a provider key or call a
live model. The Linux PDF tests require `/usr/bin/bwrap`, working user
namespaces, and `pdfinfo`, `pdftotext`, and `pdftoppm` in `/usr/bin`.
Raster integration fixtures also require ImageMagick 7 (`/usr/bin/magick`). The Office Pi fixture uses `catdoc` for RTF. Legacy DOC and XLS use the catdoc suite; PPT uses 7-Zip.
The isolated terminal Pi test also requires Bubblewrap and namespaces; it
uses a temporary project, a local socket, and synthetic credentials.

| Override | Default | Purpose |
| --- | --- | --- |
| `HARMONY_BIN` | `target/debug/harmony` | Backend used by the integration suite. |
| `HARMONY_WEBSEARCH_FIXTURE_BIN` | `target/debug/examples/websearch_fixture` | Offline fixture executable for search. |

For a Linux CI runner with the prerequisites above, use the strict entry
point after the offline build. It uses a disposable HOME, enables the
Bubblewrap integration, and fails if Bun skips any registered case:

```sh
HARMONY_PI_CLI="$(readlink -f "$HOME/.bun/bin/pi")" ./tools/ci/check-pi-integration.sh
```

Filter by test name with Bun's `-t`. For example:

```sh
HARMONY_PI_CLI="$(readlink -f "$HOME/.bun/bin/pi")" bun test pi-package/tests/suite.test.ts -t "Pi offline smoke: web search"
```

## Verify the external access pilot

The tests use a named policy, disposable sibling directories, and a local
mock model for Pi. The optional Bubblewrap checks require functioning Linux
user namespaces; the ordinary suite still verifies the operation tickets
and denial paths if those checks are off.

```sh
cargo test --locked --offline -p harmony --test external_read --test external_effects -- --include-ignored
cargo build --locked --offline -p harmony --bin harmony
HARMONY_EXTERNAL_BWRAP_TEST=1 HARMONY_PI_CLI="$(readlink -f "$HOME/.bun/bin/pi")" bun test pi-package/tests/suite.test.ts -t 'Pi external Patch'
```

## Verify the dedicated patch filesystem

Use this explicit CI check on a Linux 6.8+ runner with Bubblewrap and
working user namespaces. It fails if the fixture cannot run; it does not
silently skip. With cached dependencies:

```sh
./tools/ci/check-patch-confinement.sh --offline
```

The test uses private temporary filesystems in Bubblewrap. It checks
cross-filesystem rename rejection and applies a reviewed patch only to
the selected filesystem. It then opens a fresh mount at the same path and
checks that the old approval is refused without writing. It also checks
a source edit after preview, a nested mount even outside the paths being
edited, and strict confinement markers in the preview and receipt. The
normal suite rejects an ordinary directory when strict mode is requested.
Pi separately rejects a backend preview that does not attest the requested
boundary.

## Place new tests

Add pure adapter cases under `pi-package/tests/unit/`, and subprocess or
protocol cases under `integration/`, grouped by feature. Import test
declarations once from `suite.test.ts`. Pi-loaded `*-pi.ts` files live beside
the scenario that loads them; reusable data belongs in `fixtures/`.

Keep Rust unit tests in their owning crate and public CLI contract tests
under `crates/cli/tests/`. Keep standalone tool fixtures with the owning tool. The offline WebSearch
fixture lives in `crates/tools/websearch/examples/` and is registered as
a Cargo example by `crates/cli` because it uses the actual CLI transport.
It is not an installed command. Test observable outcomes, not help-text wording.

## TypeScript checks for the Pi package

Run from `pi-package/` with Bun:

```sh
bun install --frozen-lockfile --ignore-scripts
bunx tsc --noEmit
bun test
```

The compiler checks the adapter, extensions, and test fixtures. The local
TypeBox development version matches Pi 1.10.0 so fixtures and the Pi API
share the same schema types. For the
Pi integration tests, use the installed Pi CLI and the local Rust build
as described above.

### Dependency declaration compatibility

The Bun lockfile applies two version-specific declaration patches from
`pi-package/patches/`. Neither patch changes executable dependency code.

- Pi 1.10.0 references the unavailable `path.PlatformPath` alias. Its
  declaration now requires only the three path members its implementation
  uses: `sep`, `isAbsolute`, and `relative`.
- Gaxios 7.3.1 checks its instance method against Bun's entire global
  `fetch` object, which also has `preconnect`. The declaration now checks
  the call parameters and return type, without claiming that static member
  exists on the method.

When upgrading either package, test a clean install without its patch.
Remove the patch only after the strict check and Pi integration tests pass.


The Bun lockfile overrides Pi's transitive Undici dependency to 8.14.1 for
[GHSA-fgj4-8x8v-fqhm](https://github.com/nodejs/undici/security/advisories/GHSA-fgj4-8x8v-fqhm).
This override covers the external dependency, not the copy embedded in
Pi 1.10.0's `dist/bundle/cli.js`. To test the patched transport, set
`HARMONY_PI_CLI` to the unbundled `dist/cli.js` of a Pi installation
whose dispatcher resolves Undici 8.14.1. The Harmony lockfile does not
update a separately installed Pi.
