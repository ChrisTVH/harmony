#!/bin/sh
set -eu

cd "$(dirname "$0")/../.."
test_name=dedicated_tmpfs_confines_the_patch_to_its_filesystem
output=$(cargo test --locked "$@" -p harmony --test apply_patch -- \
  --ignored --exact "$test_name") || {
  printf '%s\n' "$output"
  exit 1
}
printf '%s\n' "$output"
if ! printf '%s\n' "$output" | grep -Fqx "test $test_name ... ok"; then
  printf '%s\n' "The required confinement test did not run." >&2
  exit 1
fi
