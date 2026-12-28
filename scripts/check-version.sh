#!/usr/bin/env bash
# Refuses a version whose third number alone grew while its changes alter what dibs does: check-version.sh <version>.
# dibs tells a person that commands behave differently by the first two numbers only.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${1:?usage: check-version.sh <version>}"
base="${VERSION%%-*}"
# The highest stable tag below this version.
previous="$({ git tag --list 'v*' | sed -nE 's/^v([0-9]+\.[0-9]+\.[0-9]+)$/\1/p'; echo "$base"; } |
  sort -t. -k1,1n -k2,2n -k3,3n -u | awk -v v="$base" '$0 == v { print last; exit } { last = $0 }')"
[[ -n "$previous" && "${previous%.*}" == "${base%.*}" ]] || exit 0
refuse() { echo "v$VERSION raises only the third number after v$previous, but $1: raise the second number." >&2; exit 1; }
notes="$(scripts/release-notes.sh "$VERSION")"
if grep -qE '^### (Changed|Removed)' <<< "$notes"; then refuse 'its CHANGELOG.md section has Changed or Removed'; fi
schema() { sed -nE 's/^const SCHEMA_VERSION = ([0-9]+);.*/\1/p'; }
was="$(git show "v$previous:src/registry.ts" | schema)"
now="$(schema < src/registry.ts)"
# Two empty readings would compare equal.
[[ -n "$was" && -n "$now" ]] || { echo "No SCHEMA_VERSION line in src/registry.ts of v$previous or of this tree." >&2; exit 1; }
[[ "$was" == "$now" ]] || refuse "SCHEMA_VERSION went from $was to $now"
