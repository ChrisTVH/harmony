# Test a Harmony change

Test the layer you changed. If a request crosses layers, add or run a check
through the public entry point instead of relying on a mock at every boundary.

| Changed area | What to verify |
| --- | --- |
| Rust tool | Valid and invalid arguments; results and limits; permission and error behavior. |
| JSONL contract | The real CLI accepts the request and reports the expected result or error. |
| Pi adapter or policy | A real Pi process sees the expected tool, review, and result. |
| Child history | A reopened child can handle a new prompt without replaying reviewed evidence. |
| TUI | Layout at the affected terminal sizes; display changes must not alter the model-facing result. |

From the repository root, run the Rust checks with dependencies already cached:

~~~sh
cargo fmt --all -- --check
cargo test --offline --workspace
cargo test --offline -p harmony --test read
~~~

## Check the Pi package

With Bun 1.5 or newer and the locked dependencies installed, run:

~~~sh
cd pi-harmony
bun fmt --check
bun check
bun lint
~~~

Use `bun fmt` (or `bun run format`) to apply the standard Pi package
format. Pass a path to format only the files you intend to change.
`bun fmt --check` (or `bun run format:check`) checks without writing;
the Pi CI script checks format, types, and lint before running the integration
suite. Any lint warning fails CI.
Types and lint also work as package scripts: `bun run check:bun` and
`bun run lint:bun`. Rust still uses `cargo fmt`.

## Check a saved child through Pi

With the project's locked Bun dependencies already installed, set
`HARMONY_PI_CLI` to the absolute path of the installed Pi package's
JavaScript CLI entry (the file its package manifest lists for the `pi`
command). The fixture runs that file with Bun. A shell launcher or standalone
binary is not a JavaScript entry. Do not derive this path from `command -v pi`:
it may return the Harmony wrapper.

~~~sh
(
  set -eu
  : "${HARMONY_PI_CLI:?Set the absolute path to the installed Pi JavaScript CLI entry}"
  case "$HARMONY_PI_CLI" in /*) ;; *) echo 'Expected an absolute Pi CLI path' >&2; exit 1;; esac
  test -f "$HARMONY_PI_CLI" && test -r "$HARMONY_PI_CLI" || exit 1
  export HARMONY_PI_CLI
  cargo build --offline -p harmony
  export HARMONY_BIN="$PWD/target/debug/harmony"
  if [ -d pi-harmony ]; then cd pi-harmony; else cd pi-package; fi
  bun node_modules/typescript/bin/tsc --noEmit
  bun test --timeout 120000 ./tests/suite.test.ts \
    --test-name-pattern 'Pi reads a reviewed live file in a saved child'
)
~~~

[The fixture](../../../pi-harmony/tests/integration/secondary/sessions-wire.ts)
uses a temporary home, a local model stub, and synthetic file data. It does
not need a real provider credential or a real session. The case can skip if
the Pi path is missing or the host is not Linux; check the pass/skip totals.
For a local sweep, run `bun run test` in the package directory; optional
integrations can skip. For CI, run
[`tools/ci/check-pi-integration.sh`](../../../tools/ci/check-pi-integration.sh)
from the repository root with `HARMONY_PI_CLI` exported and Linux integration
dependencies such as Bubblewrap available. Build the backend and the local web
search fixture first:

~~~sh
cargo build --offline -p harmony
cargo build --offline -p harmony --example websearch_fixture
~~~

The script uses a temporary home, enables the Bubblewrap tests, and rejects skips.
