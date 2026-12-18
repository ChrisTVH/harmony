#!/usr/bin/env bash
# Compute the repository's YY.M.N release version using UTC.
set -euo pipefail
export LC_ALL=C TZ=UTC
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)

ref=HEAD
case $# in
    0) ;;
    2)
        if [[ $1 != --commit ]]; then
            printf 'Usage: %s [--commit REF]\n' "$0" >&2
            exit 2
        fi
        ref=$2
        ;;
    *)
        printf 'Usage: %s [--commit REF]\n' "$0" >&2
        exit 2
        ;;
esac

commit=$(git -C "$root" rev-parse --verify --quiet --end-of-options "$ref^{commit}") || {
    printf 'Cannot compute a release version: no readable commit for %s.\n' "$ref" >&2
    exit 1
}
tags=$(git -C "$root" tag --points-at "$commit" --sort=-version:refname)
while IFS= read -r tag; do
    if [[ $tag =~ ^[0-9]{2}\.(1[0-2]|[1-9])\.[1-9][0-9]*$ ]]; then
        printf '%s\n' "$tag"
        exit 0
    fi
done <<< "$tags"

if [[ $(git -C "$root" rev-parse --is-shallow-repository) != false ]]; then
    printf 'Cannot compute a release version from shallow history without an exact release tag.\n' >&2
    exit 1
fi

if [[ $# == 0 ]]; then
    end=$(date +%s)
else
    end=$(git -C "$root" show -s --format=%ct "$commit")
fi
month_start=$(date -d "@$end" +%Y-%m-01)
start=$(date -d "$month_start 00:00:00" +%s)
calendar=$(date -d "@$end" +%y.%-m)
count=$(git -C "$root" log --format=%ct "$commit" -- |
    awk -v start="$start" -v end="$end" '$1 >= start && $1 <= end { n++ } END { print n+0 }')
printf '%s.%s\n' "$calendar" "$count"
