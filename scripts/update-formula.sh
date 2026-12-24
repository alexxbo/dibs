#!/usr/bin/env bash
# Sets the release url and sha256 in a Homebrew formula: update-formula.sh <formula.rb> <version> <sha256>.
# The release workflow runs it on Linux, on a checkout of the tap. Only those two lines change.
set -euo pipefail
(( $# == 3 )) || { echo "usage: $0 <formula.rb> <version> <sha256>" >&2; exit 2; }
FORMULA="$1" VERSION="$2" SHA="$3"
[[ -f "$FORMULA" ]] || { echo "$FORMULA not found" >&2; exit 1; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "bad version: $VERSION" >&2; exit 1; }
[[ "$SHA" =~ ^[0-9a-f]{64}$ ]] || { echo "bad sha256: $SHA" >&2; exit 1; }
# Both lines must exist, or sed would succeed without changing anything.
grep -q '^  url "' "$FORMULA" && grep -q '^  sha256 "' "$FORMULA" || { echo "$FORMULA has no url or sha256 line" >&2; exit 1; }
tmp="$(mktemp)"
sed -E -e "s#^  url \".*\"#  url \"https://github.com/alexxbo/dibs/releases/download/v$VERSION/dibs-cli-$VERSION.tgz\"#" \
       -e "s/^  sha256 \".*\"/  sha256 \"$SHA\"/" "$FORMULA" > "$tmp"
cat "$tmp" > "$FORMULA"
rm -f "$tmp"
