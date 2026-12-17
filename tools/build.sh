#!/bin/sh
# Build the native Harmony release and register this checkout with Pi.
set -eu

if [ "$#" -ne 0 ]; then
    printf 'Usage: %s\n' "$0" >&2
    exit 2
fi

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$repo"
for tool in rustup bun pi; do
    command -v "$tool" >/dev/null 2>&1 || {
        printf 'Missing required command: %s\n' "$tool" >&2
        exit 1
    }
done

: "${HOME:?HOME must be set}"
bin_dir="$HOME/.local/bin"
destination="$bin_dir/harmony"
if [ -L "$destination" ] || { [ -e "$destination" ] && [ ! -f "$destination" ]; }; then
    printf 'Refusing to replace a non-regular file: %s\n' "$destination" >&2
    exit 1
fi

target_dir=${CARGO_TARGET_DIR:-"$repo/target"}
host=$(rustup run stable rustc --print host-tuple)
rustup run stable cargo build --release --locked --target "$host" \
    --target-dir "$target_dir" -p harmony --bin harmony
(cd "$repo/pi-package" && bun install --frozen-lockfile --ignore-scripts)

# Stage on the same filesystem; a failed build or Pi install leaves the old binary intact.
mkdir -p -- "$bin_dir"
staged=$(mktemp "$bin_dir/.harmony-build.XXXXXXXX")
trap 'rm -f -- "$staged"' EXIT
trap 'exit 1' HUP INT TERM
install -m 755 -- "$target_dir/$host/release/harmony" "$staged"
pi install "$repo/pi-package"
mv -fT -- "$staged" "$destination"
printf 'Installed %s and registered %s in Pi.\n' "$destination" "$repo/pi-package"
printf '%s\n' 'Start a new Pi process to load the updated package and binary.'
