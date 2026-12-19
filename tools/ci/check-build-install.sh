#!/bin/sh
# Exercise the installer with disposable state and no dependency downloads.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
box=$(mktemp -d)
trap 'rm -rf -- "$box"' EXIT
trap 'exit 1' HUP INT TERM
repo="$box/checkout"
mkdir -p "$repo/tools/utils" "$repo/pi-harmony/launcher" "$box/stubs"
cp "$root/tools/build.sh" "$repo/tools/build.sh"
cp "$root/pi-harmony/launcher/pi" "$repo/pi-harmony/launcher/pi"
cat > "$repo/tools/utils/pi-aot" <<'EOF'
#!/bin/sh
test "${FAIL_AOT:-0}" = 0
EOF
chmod +x "$repo/tools/utils/pi-aot"
source_launcher="$repo/pi-harmony/launcher/pi"
export PATH="$box/stubs:$PATH"
export CARGO_TARGET_DIR="$box/target"
cat > "$box/stubs/rustup" <<'EOF'
#!/bin/sh
set -eu
case "$3" in
    rustc) printf 'fixture-host\n' ;;
    cargo)
        mkdir -p "$CARGO_TARGET_DIR/fixture-host/release"
        printf 'backend-%s\n' "$GEN" > "$CARGO_TARGET_DIR/fixture-host/release/harmony"
        ;;
    *) exit 2 ;;
esac
EOF
cat > "$box/stubs/bun" <<'EOF'
#!/bin/sh
set -eu
if [ "$1" = run ] && [ "$2" = --bun ]; then
    shift 2
    exec "$@"
fi
test "$*" = 'install --frozen-lockfile --ignore-scripts'
EOF
cat > "$box/stubs/pi" <<'EOF'
#!/bin/sh
set -eu
case "$1" in
    --version) printf '1.10.0\n' ;;
    list) cat "$HOME/registered" ;;
    install)
        test "$#" -eq 2 && test -d "$2" && test "${FAIL_REGISTRATION:-0}" -eq 0
        # The package must see the new backend at the time it registers.
        test "$(cat "$HOME/.local/bin/harmony")" = "backend-$GEN"
        printf '%s\n' "$2" > "$HOME/registered"
        printf '%s\n' "$GEN" >> "$HOME/registrations" ;;
    *) exit 2 ;;
esac
EOF
mv_real=$(command -v mv)
export mv_real
cat > "$box/stubs/mv" <<'EOF'
#!/bin/sh
set -eu
if [ "${FAIL_LAUNCHER:-0}" = 1 ] && [ "$4" = "$HOME/.local/bin/pi" ]; then
    case "$3" in */.harmony-build.*/launcher) exit 1;; esac
fi
exec "$mv_real" "$@"
EOF
chmod +x "$box/stubs/"*
build() { sh "$repo/tools/build.sh" >"$box/output" 2>&1; }
advance() { printf '# source version %s\n' "$GEN" >> "$source_launcher"; }

export HOME="$box/home" GEN=1
mkdir -p "$HOME/.bun/bin"
ln -s "$box/stubs/bun" "$HOME/.bun/bin/bun"
ln -s "$box/stubs/pi" "$HOME/.bun/bin/pi"
install_dir="$HOME/.local/bin"
build
cmp "$source_launcher" "$install_dir/pi"
test "$(cat "$install_dir/harmony")" = backend-1
test -x "$install_dir/pi"
test "$("$install_dir/pi" list)" = "$repo/pi-harmony"
cp "$install_dir/pi" "$box/version-one"

GEN=2
advance
build
cmp "$source_launcher" "$install_dir/pi"
test "$(cat "$install_dir/harmony")" = backend-2
set -- "$install_dir"/pi.backup.*
test "$#" -eq 1
cmp "$1" "$box/version-one"
cp "$install_dir/pi" "$box/version-two"
cp "$install_dir/.harmony-launcher.sha256" "$box/receipt-two"

GEN=3
advance
export FAIL_REGISTRATION=1
if build; then echo 'Expected Pi registration to fail' >&2; exit 1; fi
unset FAIL_REGISTRATION
cmp "$install_dir/pi" "$box/version-two"
cmp "$install_dir/.harmony-launcher.sha256" "$box/receipt-two"
test "$(cat "$install_dir/harmony")" = backend-2

export FAIL_LAUNCHER=1
if build; then echo 'Expected launcher replacement to fail' >&2; exit 1; fi
unset FAIL_LAUNCHER
test "$(cat "$HOME/registrations")" = "$(printf '1\n2')"
cmp "$install_dir/pi" "$box/version-two"
cmp "$install_dir/.harmony-launcher.sha256" "$box/receipt-two"
test "$(cat "$install_dir/harmony")" = backend-2
test -z "$(find "$install_dir" -maxdepth 1 -type d -name '.harmony-build.*' -print)"

printf '# local customization\n' >> "$install_dir/pi"
cp "$install_dir/pi" "$box/custom"
build
cmp "$install_dir/pi" "$box/custom"
cmp "$install_dir/.harmony-launcher.sha256" "$box/receipt-two"
test "$(cat "$install_dir/harmony")" = backend-3
grep -Fq 'not a recognized Harmony launcher' "$box/output"

GEN=4
ln -sfn "$box/custom" "$install_dir/pi"
build
test -L "$install_dir/pi"
test "$(readlink "$install_dir/pi")" = "$box/custom"
test "$(cat "$install_dir/harmony")" = backend-4

# Exact manually installed launchers can be adopted without replacement;
# the next release will have a receipt from which to recognize that copy.
rm "$install_dir/pi" "$install_dir/.harmony-launcher.sha256"
cp "$source_launcher" "$install_dir/pi"
build
cmp "$source_launcher" "$install_dir/pi"
test "$(cat "$install_dir/.harmony-launcher.sha256")" = "$(sha256sum < "$source_launcher" | cut -d ' ' -f 1)"
# Exact bytes without an executable bit are repaired, not reported ready as-is.
chmod 644 "$install_dir/pi"
build
test -x "$install_dir/pi"
test "$("$install_dir/pi" list)" = "$repo/pi-harmony"

# Refresh must not rebuild or register; an AOT failure leaves the launcher intact.
cp "$install_dir/pi" "$box/before-refresh"
cp "$install_dir/.harmony-launcher.sha256" "$box/receipt-before-refresh"
cp "$HOME/registrations" "$box/registrations-before-refresh"
GEN=99
advance
if FAIL_AOT=1 sh "$repo/tools/build.sh" --refresh-pi-launcher >"$box/output" 2>&1; then
    echo 'Expected failed AOT preparation to stop refresh' >&2; exit 1
fi
cmp "$box/before-refresh" "$install_dir/pi"
cmp "$box/receipt-before-refresh" "$install_dir/.harmony-launcher.sha256"
sh "$repo/tools/build.sh" --refresh-pi-launcher >"$box/output" 2>&1
cmp "$source_launcher" "$install_dir/pi"
cmp "$box/registrations-before-refresh" "$HOME/registrations"
test "$(cat "$install_dir/harmony")" = backend-4

# A native entry that aliases the managed file must not be executed as Pi.
ln -sfn "$install_dir/pi" "$HOME/.bun/bin/pi"
if build; then echo 'Expected aliased runtime to be refused' >&2; exit 1; fi
grep -q 'runtime is missing or invalid' "$box/output"

# PATH-only native installations keep working and are not shadowed.
export HOME="$box/path-home" GEN=5
mkdir -p "$HOME"
build
test ! -e "$HOME/.local/bin/pi"
test ! -e "$HOME/.local/bin/.harmony-launcher.sha256"
test "$(cat "$HOME/registrations")" = 5
grep -q 'Skipped the managed launcher' "$box/output"
# Cache identity is stable across timezones but follows dependency-only upgrades.
export HOME="$box/key-home"
global="$HOME/.bun/install/global"
dist="$global/node_modules/@earendil-works/pi-coding-agent/dist"
mkdir -p "$HOME/.bun/bin" "$dist"
printf '%s\n' '#!/bin/sh' 'echo fixture-revision' > "$HOME/.bun/bin/bun"
printf '%s\n' '// fixture CLI' > "$dist/cli.js"
chmod +x "$HOME/.bun/bin/bun" "$dist/cli.js"
ln -s "$dist/cli.js" "$HOME/.bun/bin/pi"
printf '{}\n' > "$dist/../package.json"
printf 'first\n' > "$global/bun.lock"
key=$(TZ=UTC0 sh "$source_launcher" --operator-aot-key)
test "${#key}" -eq 64
test "$key" = "$(TZ=JST-9 sh "$source_launcher" --operator-aot-key)"
printf 'second\n' > "$global/bun.lock"
next=$(sh "$source_launcher" --operator-aot-key)
test "${#next}" -eq 64 && test "$next" != "$key"
chmod 666 "$global/bun.lock"
if sh "$source_launcher" --operator-aot-key >/dev/null; then
    echo 'Expected a writable dependency lock to disable AOT' >&2; exit 1
fi
rm -- "$global/bun.lock"
unlocked=$(sh "$source_launcher" --operator-aot-key)
test "${#unlocked}" -eq 64 && test "$unlocked" != "$next"
printf '%s\n' 'Pass: refresh success and rollback, dependency and timezone cache keys.'
printf '%s\n' 'Pass: new install, managed update and backup, registration and publication failures, custom file and symlink, manual adoption.'
