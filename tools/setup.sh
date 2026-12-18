#!/bin/sh
# Install the per-user Harmony, Pi and Bun toolchain on Linux.
set -eu
# The caller's PATH is informational only; never use a user bin directory
# to discover tools that validate ownership, compile probes, or remove files.
path_pi=$(command -v pi || :)
path_bun=$(command -v bun || :)
system_path=/usr/bin:/bin
PATH=$system_path
export PATH

usage() {
    cat <<'HELP'
Usage: tools/setup.sh [--help | --uninstall [--remove-pi [--remove-bun]]]

Without options, check prerequisites, install or update Bun and Pi, then
compile and install Harmony through tools/build.sh. Pi is kept at the version
supported by this Harmony checkout. The managed pi command
runs on Bun; no Node.js or npm install is needed.

--uninstall               Remove Harmony but keep Pi and Bun.
--uninstall --remove-pi    Also remove the Pi package managed by Bun.
--uninstall --remove-pi --remove-bun
                          Also remove the user Bun runtime verified by setup.
--help                    Show this help.

Uses ~/.bun and ~/.local/bin. Put ~/.local/bin before other Pi commands in
your PATH. System packages, custom launchers, shell profiles, sessions,
settings, and project data are preserved. Close Pi before uninstalling.
HELP
}

die() { printf 'setup: %s\n' "$*" >&2; exit 1; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
owned_file() {
    [ -f "$1" ] && [ ! -L "$1" ] &&
        [ "$(stat -c %u -- "$1")" = "$owner" ]
}
digest() {
    sum=$(sha256sum < "$1") || return 1
    printf '%s\n' "${sum%% *}"
}
matches() {
    owned_file "$1" && owned_file "$2" &&
        [ "$(stat -c %a -- "$2")" = 600 ] &&
        [ "$(cat -- "$2")" = "$3" ]
}
stable_version() {
    printf '%s\n' "$1" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'
}
older() {
    # Both versions have already been validated as stable SemVer.
    [ "$1" != "$2" ] &&
        [ "$(printf '%s\n' "$1" "$2" | sort -V | head -n 1)" = "$1" ]
}

mode=install
remove_pi=no
remove_bun=no
case "${1-}" in
    -h|--help) [ "$#" -eq 1 ] || die 'unexpected argument after --help'; usage; exit ;;
    --uninstall) mode=uninstall; shift ;;
    '') [ "$#" -eq 0 ] || die 'empty argument; see --help' ;;
    *) die "unknown argument: $1 (see --help)" ;;
esac
for option do
    case "$option" in
        --remove-pi) remove_pi=yes ;;
        --remove-bun) remove_bun=yes ;;
        *) die "unknown argument: $option (see --help)" ;;
    esac
done
if [ "$remove_bun" = yes ] && [ "$remove_pi" = no ]; then
    die '--remove-bun requires --remove-pi because this Pi runs on Bun.'
fi

: "${HOME:?HOME must be set}"
case "$HOME" in /*) ;; *) die 'HOME must be an absolute directory.' ;; esac
[ "$(uname -s)" = Linux ] || die 'Harmony setup supports Linux only.'
owner=$(id -u)
[ "$owner" -ne 0 ] || die 'Run setup as your regular user, without sudo.'
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
package=@earendil-works/pi-coding-agent
source="$repo/pi-harmony"
agent_dir=${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}
case "$agent_dir" in /*) ;; *) die 'PI_CODING_AGENT_DIR must be absolute for setup.' ;; esac
bun_root="$HOME/.bun"
bun_bin="$bun_root/bin"
bin="$HOME/.local/bin"
bun="$bun_bin/bun"
native_pi="$bun_bin/pi"
launcher="$bin/pi"
backend="$bin/harmony"
backend_receipt="$bin/.harmony-backend.receipt"
launcher_receipt="$bin/.harmony-launcher.sha256"
bun_receipt="$bin/.harmony-bun.sha256"
standalone="$repo/tools/utils/pi-bun"
global="$bun_root/install/global"
pi_package="$global/node_modules/$package"
missing=no
need() {
    for dep do
        if ! command -v "$dep" >/dev/null 2>&1; then
            printf 'Missing required command: %s\n' "$dep" >&2
            missing=yes
        fi
    done
}
need cat cmp flock install mkdir mktemp mv readlink rm sha256sum stat sed
if [ "$mode" = install ]; then
    need bash cc cp curl git grep head ln sort unzip
fi
[ "$missing" = no ] || die 'Install the missing prerequisites and run setup again.'

# The launcher has a fixed native runtime location. Do not move an existing
# custom Bun install or let a configured global bin shadow the managed launcher.
[ "${BUN_INSTALL:-$bun_root}" = "$bun_root" ] &&
    [ "${BUN_INSTALL_BIN:-$bun_bin}" = "$bun_bin" ] &&
    [ "${BUN_INSTALL_GLOBAL_DIR:-$global}" = "$global" ] ||
    die 'Custom Bun locations are not supported; use the default Bun layout for setup.'
export BUN_INSTALL="$bun_root" BUN_INSTALL_BIN="$bun_bin" BUN_INSTALL_GLOBAL_DIR="$global"

# Publish only in normal per-user directories, never through a symlink.
validate_dirs() {
    for dir do
        if exists "$dir"; then
            [ -d "$dir" ] && [ ! -L "$dir" ] || die "Not a regular directory: $dir"
            case "$(stat -c '%u:%a' -- "$dir")" in
                "$owner":*[0145][0145]) ;;
                *) die "Directory is not private to your user for writing: $dir" ;;
            esac
        fi
    done
}
validate_dirs "$HOME" "$HOME/.local" "$bin" "$bun_root" "$bun_bin" "$bun_root/install" "$global"
if exists "$bun"; then
    owned_file "$bun" && [ -x "$bun" ] || die "Unsafe Bun executable: $bun"
    case "$(stat -c %a -- "$bun")" in *[0145][0145]) ;; *) die "Bun is writable by other users." ;; esac
fi
if [ "$mode" = install ]; then
    rustup=$(command -v rustup || :)
    if [ -z "$rustup" ]; then
        validate_dirs "$HOME/.cargo" "$HOME/.cargo/bin"
        rustup="$HOME/.cargo/bin/rustup"
        owned_file "$rustup" && [ -x "$rustup" ] || die 'Missing or unsafe required command: rustup.'
        case "$(stat -c %a -- "$rustup")" in *[0145][0145]) ;; *) die 'rustup is writable by other users.' ;; esac
    fi
    { "$rustup" run stable rustc --print host-tuple && "$rustup" run stable cargo --version; } >/dev/null 2>&1 ||
        die 'Missing stable Rust toolchain (run: rustup toolchain install stable).'
fi

# Verify the actual linker and SQLite library before any installation.
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
if [ "$mode" = install ]; then
    cc -x c - -Wl,-l:libsqlite3.so.0 -o "$tmp/sqlite" <<'C' ||
extern int sqlite3_libversion_number(void);
typedef struct sqlite3 sqlite3;
extern int sqlite3_open(const char *, sqlite3 **);
extern int sqlite3_exec(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
extern int sqlite3_close(sqlite3 *);
int main(void) {
    sqlite3 *db = 0;
    int version = sqlite3_libversion_number(), fts;
    if (version < 3037000 || sqlite3_open(":memory:", &db)) return 1;
    fts = sqlite3_exec(db, "CREATE VIRTUAL TABLE probe USING fts5(body)", 0, 0, 0);
    if (sqlite3_close(db)) return 1;
    return version < 3042000 || fts ? 2 : 0;
}
C
        die 'A working C toolchain and SQLite shared library (libsqlite3.so.0, 3.37+) are required.'
    result=0
    "$tmp/sqlite" || result=$?
    case "$result" in
        0) ;;
        2) printf '%s\n' 'Warning: Project Knowledge requires SQLite 3.42+ with FTS5; Memory remains available.' >&2 ;;
        *) die 'A working SQLite shared library (libsqlite3.so.0, 3.37+) is required.' ;;
    esac
fi

mkdir -p -- "$bin"
lock="$bin/.harmony-setup.lock"
if exists "$lock"; then owned_file "$lock" || die "Unsafe setup lock: $lock"; fi
umask 077
exec 8>>"$lock"
flock -x 8
cd "$repo"
if [ "$mode" = install ]; then
    if exists "$backend_receipt"; then
        owned_file "$backend_receipt" && [ "$(stat -c %a -- "$backend_receipt")" = 600 ] &&
            [ "$(sed -n '2,$p' "$backend_receipt")" = "$(printf '%s\n%s' "$source" "$agent_dir")" ] ||
            die 'This installation belongs to a different checkout or Pi agent directory, or has an invalid receipt.'
    fi
fi
export PI_CODING_AGENT_DIR="$agent_dir"
pi_native() { PI_OFFLINE=1 "$bun" run --bun "$native_pi" "$@"; }
# Bun's executable may be a symlink, and a package may be linked from an
# internal store. A link outside Bun's global directory is not managed here.
physical_global() {
    resolved=$(readlink -e -- "$1") || return 1
    case "$resolved" in "$global"/*) ;; *) return 1 ;; esac
    member=$resolved
    while [ "$member" != "$global" ]; do
        case "$(stat -c '%u:%a' -- "$member")" in
            "$owner":*[0145][0145]) ;;
            *) return 1 ;;
        esac
        member=${member%/*}
    done
    printf '%s\n' "$resolved"
}
validate_dirs "$global/node_modules" "$global/node_modules/@earendil-works"
managed_package() {
    package_dir=$(physical_global "$pi_package") && [ -d "$package_dir" ] &&
        owned_file "$package_dir/package.json" &&
        physical_global "$package_dir/package.json" >/dev/null &&
        [ -d "$package_dir/dist" ] && [ ! -L "$package_dir/dist" ] &&
        owned_file "$package_dir/dist/cli.js" &&
        physical_global "$package_dir/dist/cli.js" >/dev/null
}
managed_pi() {
    [ -L "$native_pi" ] && [ "$(stat -c %u -- "$native_pi")" = "$owner" ] &&
        [ -x "$native_pi" ] && managed_package &&
        [ "$(readlink -e -- "$native_pi")" = "$package_dir/dist/cli.js" ]
}
if exists "$pi_package"; then
    managed_package || die "Custom or unsafe Pi package at $pi_package; leaving it unchanged."
fi
# Verify the standard entry before executing or removing it. Other Pi
# installations may coexist and are not modified by this script.
if exists "$native_pi"; then
    managed_pi || die "Custom Pi entry at $native_pi; move it aside before using setup."
elif [ -n "$path_pi" ] && [ "$path_pi" != "$launcher" ] && [ "$mode" = install ]; then
    printf 'Keeping the existing Pi at %s; using a separate Bun-managed Pi.\n' "$path_pi"
fi

if [ "$mode" = uninstall ]; then
    if managed_pi && ! [ -x "$bun" ]; then
        die 'Bun is needed to unregister Harmony or remove its Pi package.'
    fi
    build_lock="$bin/.harmony-build.lock"
    if exists "$build_lock"; then owned_file "$build_lock" || die "Unsafe build lock: $build_lock"; fi
    exec 9>>"$build_lock"
    flock -x 9

    if exists "$backend"; then
        if ! owned_file "$backend" ||
            ! matches "$backend" "$backend_receipt" "$(printf '%s\n%s\n%s' "$(digest "$backend")" "$source" "$agent_dir")"; then
            die 'The Harmony backend is not verified for this checkout. Rebuild from its original checkout before uninstalling.'
        fi
    elif exists "$backend_receipt"; then
        owned_file "$backend_receipt" || die "Unsafe backend receipt: $backend_receipt"
        [ "$(sed -n '2,3p' "$backend_receipt")" = "$(printf '%s\n%s' "$source" "$agent_dir")" ] ||
            die 'Harmony was registered from a different checkout or Pi agent directory.'
    fi

    launcher_mode=custom
    if owned_file "$launcher"; then
        if cmp -s -- "$launcher" "$source/launcher/pi" ||
            matches "$launcher" "$launcher_receipt" "$(digest "$launcher")"; then
            launcher_mode=harmony
        elif cmp -s -- "$launcher" "$standalone"; then
            launcher_mode=standalone
        fi
    fi
    if [ "$remove_bun" = yes ] && exists "$bun"; then
        if ! owned_file "$bun" || ! matches "$bun" "$bun_receipt" "$(digest "$bun")"; then
            die 'Bun was not verified by this setup, or changed since. Use its original installer to remove it.'
        fi
        for entry in "$bun_bin"/* "$bun_bin"/.[!.]* "$bun_bin"/..?*; do
            exists "$entry" || continue
            case "$entry" in
                "$bun"|"$native_pi") ;;
                "$bun_bin/bunx")
                    [ -L "$entry" ] && [ "$entry" -ef "$bun" ] ||
                        die "Keeping Bun: $entry is not its managed link." ;;
                *) die "Keeping Bun: another command uses $bun_bin ($entry)." ;;
            esac
        done
    fi
    if { exists "$backend_receipt" || [ "$launcher_mode" = harmony ]; } &&
        { ! owned_file "$bun" || ! managed_pi; }; then
        die 'Native Pi on Bun is needed to unregister Harmony safely. Restore it before uninstalling.'
    fi
    if managed_pi && [ -x "$bun" ]; then
        # Pi returns 1 when the source is already absent. Other failures must
        # not leave a registered extension pointing at a deleted backend.
        if ! output=$(NO_COLOR=1 pi_native remove "$source" --no-approve 2>&1); then
            absent="No matching package found for $source"
            case "$output" in
                "$absent"|"$(printf 'Removing %s...\n%s' "$source" "$absent")") ;;
                *) die "$output" ;;
            esac
        fi
    fi
    case "$launcher_mode:$remove_pi" in
        harmony:no)
            replacement=$(mktemp "$bin/.harmony-pi.XXXXXXXX")
            if ! install -m 755 -- "$standalone" "$replacement" ||
                ! mv -fT -- "$replacement" "$launcher"; then
                rm -f -- "$replacement"
                die 'Could not publish the standalone Pi launcher.'
            fi ;;
        harmony:yes|standalone:yes) rm -f -- "$launcher" ;;
    esac
    if [ "$launcher_mode" = harmony ] && owned_file "$launcher_receipt"; then
        rm -f -- "$launcher_receipt"
    fi
    rm -f -- "$backend" "$backend_receipt"
    if [ "$remove_pi" = yes ] && managed_pi; then
        [ -x "$bun" ] || die 'Bun is needed to remove its Pi package.'
        "$bun" remove -g --ignore-scripts "$package"
        ! exists "$native_pi" || die 'Bun did not remove the native Pi entry.'
    fi
    if [ "$remove_bun" = yes ] && exists "$bun"; then
        if [ -L "$bun_bin/bunx" ] && [ "$bun_bin/bunx" -ef "$bun" ]; then
            rm -f -- "$bun_bin/bunx"
        fi
        rm -f -- "$bun" "$bun_receipt"
    fi
    printf '%s\n' 'Uninstalled Harmony. Sessions, settings and project data were kept.'
    exit
fi

# Compare upstream stable releases before downloading or updating anything.
# An external Bun is left alone; the Harmony launcher needs its own user copy.
current=
if exists "$bun"; then
    current=$("$bun" --version)
    stable_version "$current" || die "Cannot compare the installed Bun version: $current"
elif [ -n "$path_bun" ]; then
    printf 'Keeping the existing Bun at %s; installing the user copy Harmony needs.\n' "$path_bun"
fi
latest_url=$(curl -fsSL --retry 2 -o /dev/null -w '%{url_effective}' \
    https://github.com/oven-sh/bun/releases/latest)
case "$latest_url" in
    https://github.com/oven-sh/bun/releases/tag/bun-v*) latest=${latest_url##*bun-v} ;;
    *) die 'Could not determine the latest stable Bun version.' ;;
esac
stable_version "$latest" || die "Invalid stable Bun version: $latest"
if [ -z "$current" ] || older "$current" "$latest"; then
    curl -fsSL --retry 2 -o "$tmp/bun-install.sh" https://bun.sh/install
    # Execute the official installer in a scratch home so it cannot edit the
    # operator's shell startup files. Publish only the checked Bun binary.
    mkdir -- "$tmp/home"
    HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/home/.config" SHELL=/bin/sh \
        BUN_INSTALL="$tmp/bun" GITHUB=https://github.com \
        bash "$tmp/bun-install.sh" "bun-v$latest"
    [ "$("$tmp/bun/bin/bun" --version)" = "$latest" ] || die 'Installed Bun version did not match.'
    mkdir -p -- "$bun_bin"
    bun_stage=$(mktemp "$bun_bin/.harmony-bun.XXXXXXXX")
    if ! install -m 755 -- "$tmp/bun/bin/bun" "$bun_stage" ||
        ! mv -fT -- "$bun_stage" "$bun"; then
        rm -f -- "$bun_stage"
        die 'Could not publish Bun.'
    fi
    if ! exists "$bun_bin/bunx"; then ln -s -- bun "$bun_bin/bunx"; fi
else
    printf 'Bun %s is up to date.\n' "$current"
fi

current=
if managed_pi; then
    current=$(pi_native --version)
    stable_version "$current" || die "Cannot compare the installed Pi version: $current"
fi
# The native hooks target the same Pi version as Harmony's Pi patch.
# Follow that declared version, not an untested upstream latest release.
supported=$("$bun" -e '
    const manifest = await Bun.file(process.argv[1]).json();
    const prefix = process.argv[2] + "@";
    const pins = Object.keys(manifest.patchedDependencies ?? {}).filter(k => k.startsWith(prefix));
    if (pins.length !== 1) process.exit(1);
    console.log(pins[0].slice(prefix.length));
' "$source/package.json" "$package") || die 'Cannot determine which Pi version Harmony supports.'
stable_version "$supported" || die "Invalid Pi version in the Harmony manifest: $supported"
if [ -z "$current" ] || older "$current" "$supported"; then
    "$bun" add -g --ignore-scripts "$package@$supported"
    if ! managed_pi || [ "$(pi_native --version)" != "$supported" ]; then
        die 'Pi did not install as a runnable Bun-managed package.'
    fi
elif [ "$current" = "$supported" ]; then
    printf 'Pi %s is up to date for Harmony.\n' "$current"
else
    die "Pi $current is newer than Harmony supports ($supported). No downgrade was made."
fi

# Record only a successful, verified per-user installation. An already
# up-to-date Bun at the standard location can also be removed explicitly.
if exists "$bun_receipt"; then owned_file "$bun_receipt" || die "Unsafe Bun receipt: $bun_receipt"; fi
mkdir "$tmp/build-bin"
ln -s -- "$rustup" "$tmp/build-bin/rustup"
ln -s -- "$bun" "$tmp/build-bin/bun"
ln -s -- "$native_pi" "$tmp/build-bin/pi"
PATH="$tmp/build-bin:$system_path" sh "$repo/tools/build.sh"
bun_digest=$(digest "$bun")
if ! matches "$bun" "$bun_receipt" "$bun_digest"; then
    receipt_stage=$(mktemp "$bin/.harmony-bun.XXXXXXXX")
    if ! printf '%s\n' "$bun_digest" > "$receipt_stage" ||
        ! mv -fT -- "$receipt_stage" "$bun_receipt"; then
        rm -f -- "$receipt_stage"
        die 'Could not record the Bun runtime for selective removal.'
    fi
fi
printf 'To use the managed Pi command, put %s before other Pi commands in PATH.\n' "$bin"
