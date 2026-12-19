#!/bin/sh
# Run the real Pi suite offline. Missing integrations must not pass CI.
set -eu
cd "$(dirname "$0")/../.."

if [ -z "${HARMONY_PI_CLI:-}" ] || [ ! -f "$HARMONY_PI_CLI" ] || [ ! -r "$HARMONY_PI_CLI" ]; then
    printf '%s\n' 'Set HARMONY_PI_CLI to the readable base Pi JavaScript entry point.' >&2
    exit 1
fi
HARMONY_PI_CLI=$(realpath "$HARMONY_PI_CLI")
export HARMONY_PI_CLI HARMONY_EXTERNAL_BWRAP_TEST=1
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
mkdir "$scratch/home"
(
    cd pi-harmony
    HOME="$scratch/home"
    export HOME
    bun run format:check
    bun run check:bun
    bun run lint:bun
)
HOME="$scratch/home" bun test --timeout 20000 pi-harmony/tests/suite.test.ts >"$scratch/result" 2>&1 || {
    cat "$scratch/result"
    exit 1
}
cat "$scratch/result"
if ! grep -Eq '^[[:space:]]+[1-9][0-9]* pass$' "$scratch/result" ||
    ! grep -Eq '^[[:space:]]+0 fail$' "$scratch/result" ||
    grep -Eq '^[[:space:]]+[1-9][0-9]* skip(ped)?$|^\(skip\)' "$scratch/result"; then
    printf '%s\n' 'The Pi integration suite did not report a complete, passing run.' >&2
    exit 1
fi
