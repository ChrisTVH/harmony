#!/bin/sh
# Build and install Harmony, or refresh its managed Pi launcher and AOT cache.
set -eu

refresh=no
case "$#:${1-}" in
    0:) ;;
    1:--refresh-pi-launcher) refresh=yes ;;
    *) printf 'Usage: %s [--refresh-pi-launcher]\n' "$0" >&2; exit 2 ;;
esac

repo=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$repo"
required="flock sha256sum"
if [ "$refresh" = no ]; then required="$required rustup bun pi"; fi
for tool in $required; do
    command -v "$tool" >/dev/null 2>&1 || {
        printf 'Missing required command: %s\n' "$tool" >&2
        exit 1
    }
done

: "${HOME:?HOME must be set}"
bin_dir="$HOME/.local/bin"
destination="$bin_dir/harmony"
launcher="$bin_dir/pi"
source_launcher="$repo/pi-harmony/launcher/pi"
receipt="$bin_dir/.harmony-launcher.sha256"
backend_receipt="$bin_dir/.harmony-backend.receipt"
lock="$bin_dir/.harmony-build.lock"
operator=$(id -u)

refuse_nonregular() {
    if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
        printf 'Refusing to replace a non-regular file: %s\n' "$1" >&2
        exit 1
    fi
}

owned_regular() {
    [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c %u -- "$1")" = "$operator" ]
}

fingerprint() {
    sum=$(sha256sum < "$1") || return 1
    printf '%s\n' "${sum%% *}"
}

refuse_nonregular "$destination"
sh -n "$source_launcher"
target_dir=${CARGO_TARGET_DIR:-"$repo/target"}
if [ "$refresh" = no ]; then
    host=$(rustup run stable rustc --print host-tuple)
    rustup run stable cargo build --release --locked --target "$host" \
        --target-dir "$target_dir" -p harmony --bin harmony
    (cd "$repo/pi-harmony" && bun install --frozen-lockfile --ignore-scripts)
else
    if ! owned_regular "$destination" || [ ! -x "$destination" ]; then
        printf '%s\n' 'Refresh requires the existing Harmony backend; run the full build first.' >&2
        exit 1
    fi
    for dir in "$HOME" "$HOME/.local" "$bin_dir"; do
        case "$(stat -c '%u:%a' -- "$dir")" in
            "$operator":*[0145][0145]) [ ! -L "$dir" ] && continue ;;
        esac
        printf 'Refusing to refresh the launcher in an unsafe directory: %s\n' "$dir" >&2
        exit 1
    done
fi

# Prepare and publish on the same filesystem. Do not claim a launcher with
# custom bytes or a symlink, even if it points to a valid copy of Harmony.
mkdir -p -- "$bin_dir"
refuse_nonregular "$lock"
exec 9>>"$lock"
flock -x 9
if [ -e "$backend_receipt" ] || [ -L "$backend_receipt" ]; then
    if ! owned_regular "$backend_receipt" || [ "$(stat -c %a -- "$backend_receipt")" != 600 ] ||
        [ "$(sed -n '2,$p' "$backend_receipt")" != "$(printf '%s\n%s' "$repo/pi-harmony" "${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}")" ]; then
        printf '%s\n' 'Refusing to replace the backend of a different checkout or Pi agent directory, or an invalid receipt.' >&2
        exit 1
    fi
fi
refuse_nonregular "$destination"
stage=
backup=
backend_changed=no
launcher_changed=no
receipt_changed=no
backend_receipt_changed=no
committed=no
cleanup() {
    status=$?
    trap - EXIT
    trap '' HUP INT TERM
    rollback_failed=no
    if [ "$committed" = no ]; then
        if [ "$backend_receipt_changed" = yes ]; then
            if [ -f "$stage/old-backend-receipt" ]; then
                mv -fT -- "$stage/old-backend-receipt" "$backend_receipt" || rollback_failed=yes
            else
                rm -f -- "$backend_receipt" || rollback_failed=yes
            fi
        fi
        if [ "$receipt_changed" = yes ]; then
            if [ -f "$stage/old-receipt" ]; then
                mv -fT -- "$stage/old-receipt" "$receipt" || rollback_failed=yes
            else
                rm -f -- "$receipt" || rollback_failed=yes
            fi
        fi
        if [ "$launcher_changed" = yes ]; then
            if [ -n "$backup" ]; then
                mv -fT -- "$stage/old-launcher" "$launcher" || rollback_failed=yes
            else
                rm -f -- "$launcher" || rollback_failed=yes
            fi
        fi
        if [ "$backend_changed" = yes ]; then
            if [ -f "$stage/old-backend" ]; then
                mv -fT -- "$stage/old-backend" "$destination" || rollback_failed=yes
            else
                rm -f -- "$destination" || rollback_failed=yes
            fi
        fi
    fi
    if [ "$rollback_failed" = yes ]; then
        printf 'Installation rollback was incomplete. Recovery files remain in %s.\n' "$stage" >&2
        exit 1
    fi
    if [ -n "$stage" ]; then rm -rf -- "$stage"; fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
stage=$(mktemp -d "$bin_dir/.harmony-build.XXXXXXXX")
if [ "$refresh" = no ]; then
    install -m 755 -- "$target_dir/$host/release/harmony" "$stage/backend"
fi
install -m 755 -- "$source_launcher" "$stage/launcher"
sh -n "$stage/launcher"
new_digest=$(fingerprint "$stage/launcher")
mode=custom
previous=
if [ ! -e "$launcher" ] && [ ! -L "$launcher" ]; then
    mode=new
elif owned_regular "$launcher"; then
    previous=$(fingerprint "$launcher")
    if [ "$previous" = "$new_digest" ]; then
        if [ -x "$launcher" ]; then mode=current; else mode=replace; fi
    elif [ -f "$repo/tools/utils/pi-bun" ] && cmp -s -- "$launcher" "$repo/tools/utils/pi-bun"; then
        mode=replace
    elif owned_regular "$receipt" && [ "$(stat -c %a -- "$receipt")" = 600 ] &&
        [ "$(cat -- "$receipt")" = "$previous" ]; then
        mode=replace
    fi
fi

# The managed launcher invokes this exact Bun/Pi pair. Never publish it over
# its own runtime. A PATH-only native installation can still use the extension.
native_bun="$HOME/.bun/bin/bun"
native_pi="$HOME/.bun/bin/pi"
if [ "$refresh" = no ]; then registration=$(command -v pi); fi
native_layout=no
if [ -f "$native_bun" ] && [ -x "$native_bun" ] &&
    [ -f "$native_pi" ] && [ -x "$native_pi" ] &&
    ! [ "$native_pi" -ef "$native_bun" ] &&
    ! [ "$native_pi" -ef "$launcher" ] && ! [ "$native_bun" -ef "$launcher" ] &&
    ! cmp -s -- "$native_pi" "$stage/launcher" &&
    { [ "$refresh" = yes ] || "$native_bun" run --bun "$native_pi" --version >/dev/null; }; then
    native_layout=yes
else
    case "$mode" in
        current|replace)
            printf 'Cannot update managed launcher: its native Bun/Pi runtime is missing or invalid.\n' >&2
            exit 1 ;;
        new) mode=unsupported ;;
    esac
fi

if [ "$refresh" = yes ]; then
    case "$mode" in
        custom|unsupported)
            printf 'Cannot refresh the managed launcher: %s is not recognized or native Bun/Pi is missing.\n' "$launcher" >&2
            exit 1 ;;
    esac
fi
if [ "$native_layout" = yes ] && [ "$mode" != custom ]; then
    if "$repo/tools/utils/pi-aot"; then
        printf '%s\n' 'Prepared the managed Pi AOT cache.'
    elif [ "$refresh" = yes ]; then
        printf '%s\n' 'Could not prepare Pi AOT; the installed launcher was not changed.' >&2
        exit 1
    else
        printf '%s\n' 'Pi AOT is unavailable; the managed launcher will use Bun JIT.' >&2
    fi
fi

case "$mode" in
new|current|replace)
    refuse_nonregular "$receipt"
    if [ -f "$receipt" ]; then cp -p -- "$receipt" "$stage/old-receipt"; fi
    (umask 077; printf '%s\n' "$new_digest" > "$stage/receipt")
    ;;
esac
if [ "$refresh" = no ]; then
    if [ -f "$destination" ]; then cp -p -- "$destination" "$stage/old-backend"; fi
    refuse_nonregular "$backend_receipt"
    if [ -f "$backend_receipt" ]; then
        cp -p -- "$backend_receipt" "$stage/old-backend-receipt"
    fi
    backend_digest=$(fingerprint "$stage/backend")
    (umask 077; printf '%s\n%s\n%s\n' "$backend_digest" "$repo/pi-harmony" \
        "${PI_CODING_AGENT_DIR:-"$HOME/.pi/agent"}" > "$stage/backend-receipt")
fi

case "$mode" in
    new)
        if [ -e "$launcher" ] || [ -L "$launcher" ]; then
            printf 'Pi launcher appeared during installation; leaving it unchanged.\n' >&2
            exit 1
        fi
        ;;
    current|replace)
        if ! owned_regular "$launcher" || [ "$(fingerprint "$launcher")" != "$previous" ]; then
            printf 'Pi launcher changed during installation; leaving it unchanged.\n' >&2
            exit 1
        fi
        ;;
esac
if [ "$mode" = replace ]; then
    cp -p -- "$launcher" "$stage/old-launcher"
    backup=$(mktemp "$bin_dir/pi.backup.XXXXXXXX")
    cp -p -- "$stage/old-launcher" "$backup"
    printf 'Previous Harmony launcher backed up at %s.\n' "$backup"
fi
# Defer signals across the short publication sequence. Each destination
# is replaced by rename, and a later failure restores the preceding files.
trap ':' HUP INT TERM
if [ "$refresh" = no ]; then
    mv -fT -- "$stage/backend" "$destination"
    backend_changed=yes
    mv -fT -- "$stage/backend-receipt" "$backend_receipt"
    backend_receipt_changed=yes
fi
case "$mode" in
    new|replace)
        mv -fT -- "$stage/launcher" "$launcher"
        launcher_changed=yes
        ;;
esac
case "$mode" in
    new|current|replace)
        mv -fT -- "$stage/receipt" "$receipt"
        receipt_changed=yes ;;
esac

if [ "$refresh" = yes ]; then
    committed=yes
    printf 'Refreshed the managed Pi launcher at %s. Start a new Pi process to apply it.\n' "$launcher"
    exit 0
fi

# Registration is the final effect. Pi owns its settings: roll back our own
# files on failure, without claiming to undo writes Pi may already have made.
trap 'exit 1' HUP INT TERM
register_package() {
    if [ "$native_layout" = yes ]; then
        "$native_bun" run --bun "$native_pi" install "$repo/pi-harmony"
    else
        "$registration" install "$repo/pi-harmony"
    fi
}
if ! register_package; then
    printf 'Pi registration failed; restoring Harmony files. Check registration with pi list.\n' >&2
    exit 1
fi
committed=yes

printf 'Installed %s and registered %s in Pi.\n' "$destination" "$repo/pi-harmony"
if [ "$mode" = custom ]; then
    printf 'Kept %s unchanged: it is not a recognized Harmony launcher. Update a legacy launcher separately.\n' "$launcher" >&2
elif [ "$mode" = unsupported ]; then
    printf 'Skipped the managed launcher: it needs runnable Bun and native Pi in ~/.bun/bin.\n' >&2
else
    printf 'Harmony launcher is ready at %s.\n' "$launcher"
fi
printf '%s\n' 'Start a new Pi process to load the updated package and binary.'
