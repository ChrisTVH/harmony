#!/bin/sh
# End-to-end setup CLI checks in a disposable home, without downloads.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd -P)
box=$(mktemp -d)
trap 'rm -rf -- "$box"' EXIT
trap 'exit 1' HUP INT TERM
repo="$box/checkout with spaces"
mkdir -p "$repo/tools/utils" "$repo/pi-harmony/launcher" "$box/stubs"
cp "$root/tools/setup.sh" "$root/tools/build.sh" "$repo/tools/"
# Substitute the fixture system bin in the isolated copy only.
sed -i "s|^system_path=/usr/bin:/bin$|system_path=$box/stubs:/usr/bin:/bin|" "$repo/tools/setup.sh"
grep -Fq "system_path=$box/stubs:" "$repo/tools/setup.sh"
cp "$root/tools/utils/pi-bun" "$repo/tools/utils/"
cp "$root/pi-harmony/launcher/pi" "$repo/pi-harmony/launcher/pi"
export HOME="$box/home" PATH="$box/stubs:$PATH" CARGO_TARGET_DIR="$box/target"
unset BUN_INSTALL BUN_INSTALL_BIN BUN_INSTALL_GLOBAL_DIR PI_CODING_AGENT_DIR
export FIXTURE="$box" BUN_TARGET=1.4.4
mkdir "$HOME"
printf '%s\n' '{"patchedDependencies":{"@earendil-works/pi-coding-agent@1.10.0":"fixture.patch"}}' \
    > "$repo/pi-harmony/package.json"

cat > "$box/stubs/curl" <<'STUB'
#!/bin/sh
set -eu
case "$*" in
    *https://github.com/oven-sh/bun/releases/latest)
        printf 'https://github.com/oven-sh/bun/releases/tag/bun-v%s' "$BUN_TARGET" ;;
    *https://bun.sh/install)
        while [ "$1" != -o ]; do shift; done
        cat > "$2" <<'INSTALL'
set -eu
test "$HOME" = "${BUN_INSTALL%/*}/home"
test "$SHELL" = /bin/sh
mkdir -p "$BUN_INSTALL/bin"
sed "s/%%VERSION%%/${1#bun-v}/g" "$FIXTURE/bun.in" > "$BUN_INSTALL/bin/bun"
chmod +x "$BUN_INSTALL/bin/bun"
printf 'bun:%s\n' "$1" >> "$FIXTURE/log"
INSTALL
        ;;
    *) exit 2 ;;
esac
STUB
cat > "$box/stubs/rustup" <<'STUB'
#!/bin/sh
set -eu
test "${MISSING_STABLE:-no}" = no
case "$3" in
    rustc) printf 'fixture-host\n' ;;
    cargo)
        if [ "$4" = --version ]; then exit 0; fi
        mkdir -p "$CARGO_TARGET_DIR/fixture-host/release"
        printf 'fixture backend\n' > "$CARGO_TARGET_DIR/fixture-host/release/harmony"
        printf 'build\n' >> "$FIXTURE/log" ;;
    *) exit 2 ;;
esac
STUB
cat > "$box/bun.in" <<'STUB'
#!/bin/sh
set -eu
case "$1" in
    --version) printf '%s\n' %%VERSION%% ;;
    -e) test -f "$3"; sed -n 's/.*pi-coding-agent@\([0-9.]*\)".*/\1/p' "$3" ;;
    add)
        test "$2 $3" = '-g --ignore-scripts'
        package="${4%@*}"
        test "$package" = '@earendil-works/pi-coding-agent'
        dest="$BUN_INSTALL_GLOBAL_DIR/node_modules/$package"
        mkdir -p "$dest/dist"
        cp "$FIXTURE/pi.in" "$dest/dist/cli.js"
        chmod +x "$dest/dist/cli.js"
        ln -sfn "$dest/dist/cli.js" "$BUN_INSTALL_BIN/pi"
        printf '%s\n' "${4##*@}" > "$dest/version"
        printf '{}\n' > "$dest/package.json"
        printf 'pi:%s\n' "${4##*@}" >> "$FIXTURE/log" ;;
    remove)
        test "$*" = 'remove -g --ignore-scripts @earendil-works/pi-coding-agent'
        rm -rf -- "$BUN_INSTALL_GLOBAL_DIR/node_modules/$4"
        rm -- "$BUN_INSTALL_BIN/pi"
        printf 'pi:remove\n' >> "$FIXTURE/log" ;;
    run)
        test "$2" = --bun
        shift 2
        exec "$@" ;;
    install) test "$*" = 'install --frozen-lockfile --ignore-scripts' ;;
    *) exit 2 ;;
esac
STUB
cat > "$box/pi.in" <<'STUB'
#!/bin/sh
set -eu
if [ "$1" = --no-builtin-tools ]; then
    test "$2" = --exclude-tools
    shift 3
fi
case "$1" in
    --version) cat "$(dirname "$(readlink -f "$0")")/../version" ;;
    install) printf '%s\n' "$2" > "$HOME/registered" ;;
    remove)
        test "$3" = --no-approve
        if [ -f "$HOME/registered" ]; then
            test "$(cat "$HOME/registered")" = "$2"
            rm -- "$HOME/registered"
        else
            printf 'Removing %s...\nNo matching package found for %s\n' "$2" "$2" >&2
            exit 1
        fi ;;
    *) exit 2 ;;
esac
STUB
chmod +x "$box/stubs/"*
setup() { sh "$repo/tools/setup.sh" "$@" > "$box/output" 2>&1; }
run() { setup "$@" || { cat "$box/output" >&2; exit 1; }; }
run --help
grep -Fq -- '--remove-bun' "$box/output"
if setup --uninstall --remove-bun; then exit 1; fi
grep -Fq 'requires --remove-pi' "$box/output"
if MISSING_STABLE=yes setup; then exit 1; fi
grep -Fq 'Missing stable Rust toolchain' "$box/output"
test ! -e "$HOME/.bun"
test ! -e "$HOME/.local"
mkdir -p "$HOME/.bun/bin"
chmod 0777 "$HOME/.bun/bin"
if setup; then exit 1; fi
grep -Fq 'not private' "$box/output"
chmod 0755 "$HOME/.bun/bin"

# Exercise both capability decisions with the real preflight C code;
# override just the linked library version in these two isolated probes.
cat > "$box/stubs/cc" <<'STUB'
#!/bin/sh
exec /usr/bin/cc "$@" -x c "$FIXTURE/sqlite-version.c"
STUB
chmod +x "$box/stubs/cc"
printf 'int sqlite3_libversion_number(void) { return 3036000; }\n' > "$box/sqlite-version.c"
if setup; then exit 1; fi
grep -Fq '3.37+) is required' "$box/output"
test ! -e "$HOME/.local"
printf 'int sqlite3_libversion_number(void) { return 3041000; }\n' > "$box/sqlite-version.c"
run
grep -Fq 'Project Knowledge requires SQLite 3.42+ with FTS5' "$box/output"
rm "$box/stubs/cc"
test "$(cat "$HOME/registered")" = "$repo/pi-harmony"
launcher="$HOME/.local/bin/pi"
backend="$HOME/.local/bin/harmony"
bun="$HOME/.bun/bin/bun"
test "$("$launcher" --version)" = 1.10.0
test "$("$bun" --version)" = 1.4.4
test -x "$backend"
if PI_CODING_AGENT_DIR="$box/second-agent" setup; then exit 1; fi
grep -Fq 'different checkout or Pi agent directory' "$box/output"
test "$(cat "$HOME/registered")" = "$repo/pi-harmony"
test "$(cat "$box/log")" = "$(printf 'bun:bun-v1.4.4\npi:1.10.0\nbuild')"

package_dir="$HOME/.bun/install/global/node_modules/@earendil-works/pi-coding-agent"
# An external linked checkout must never be treated as Bun-managed, with
# either a valid-looking executable symlink or no executable symlink at all.
mv "$package_dir" "$box/external-pi"
ln -s "$box/external-pi" "$package_dir"
cp "$box/log" "$box/before-linked"
if setup; then exit 1; fi
grep -Fq 'Custom or unsafe Pi package' "$box/output"
if setup --uninstall --remove-pi; then exit 1; fi
grep -Fq 'Custom or unsafe Pi package' "$box/output"
rm "$HOME/.bun/bin/pi"
if setup; then exit 1; fi
grep -Fq 'Custom or unsafe Pi package' "$box/output"
cmp "$box/log" "$box/before-linked"
test -d "$box/external-pi/dist"
test -L "$package_dir"
test -f "$HOME/registered"
rm "$package_dir"
# Internal Bun store links remain usable.
store="$HOME/.bun/install/global/node_modules/.bun"
mkdir -p "$store"
mv "$box/external-pi" "$store/pi"
ln -s "$store/pi" "$package_dir"
ln -s "$package_dir/dist/cli.js" "$HOME/.bun/bin/pi"
chmod o+w "$store/pi/dist"
if setup; then exit 1; fi
grep -Fq 'Custom or unsafe Pi package' "$box/output"
chmod o-w "$store/pi/dist"

rm "$HOME/.local/bin/.harmony-bun.sha256"
run
test -f "$HOME/.local/bin/.harmony-bun.sha256"
test "$(tail -n 2 "$box/log")" = "$(printf 'build\nbuild')"
grep -Fq 'up to date' "$box/output"

export BUN_TARGET=1.4.5
sed -i 's/1\.10\.0/1.10.1/' "$repo/pi-harmony/package.json"
run
test "$("$bun" --version)" = 1.4.5
test "$("$launcher" --version)" = 1.10.1
test "$(tail -n 3 "$box/log")" = "$(printf 'bun:bun-v1.4.5\npi:1.10.1\nbuild')"
sed -i 's/1\.10\.1/1.10.0/' "$repo/pi-harmony/package.json"
if setup; then exit 1; fi
grep -Fq 'No downgrade was made' "$box/output"
test "$("$launcher" --version)" = 1.10.1
sed -i 's/1\.10\.0/1.10.1/' "$repo/pi-harmony/package.json"

mkdir -p "$HOME/.pi/harmony"
printf 'session fixture\n' > "$HOME/.pi/harmony/session"
cp "$backend" "$box/backend"
printf 'local change\n' >> "$backend"
if setup --uninstall; then exit 1; fi
test -e "$HOME/registered"
grep -Fq 'not verified' "$box/output"
cp "$box/backend" "$backend"

if PI_CODING_AGENT_DIR="$box/other-agent" setup --uninstall; then exit 1; fi
test -e "$HOME/registered"
grep -Fq 'not verified' "$box/output"

run --uninstall
test ! -e "$backend"
test ! -e "$HOME/registered"
cmp "$launcher" "$repo/tools/utils/pi-bun"
test "$("$launcher" --version)" = 1.10.1
test -e "$HOME/.pi/harmony/session"
run --uninstall
run
cmp "$launcher" "$repo/pi-harmony/launcher/pi"

run --uninstall --remove-pi
test ! -e "$HOME/.bun/bin/pi"
test ! -e "$launcher"
test "$("$bun" --version)" = 1.4.5
run
touch "$HOME/.bun/bin/other-global-tool"
if setup --uninstall --remove-pi --remove-bun; then exit 1; fi
test -e "$HOME/registered"
grep -Fq 'another command' "$box/output"
rm "$HOME/.bun/bin/other-global-tool"

run --uninstall --remove-pi --remove-bun
test ! -e "$backend"
test ! -e "$HOME/registered"
test ! -e "$bun"
test ! -L "$HOME/.bun/bin/bunx"
test ! -L "$HOME/.bun/bin/pi"
test -e "$HOME/.pi/harmony/session"
printf '%s\n' 'Pass: setup preflight, fresh install, version checks, updates, no downgrade, and all uninstall modes.'
