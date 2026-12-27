#!/usr/bin/env bash
# Prints the CHANGELOG.md section of a version ($1, e.g. 0.2.0-alpha.1); fails when there is none, so a tag cut
# before Unreleased is moved under its version cannot publish the wrong notes.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${1:?usage: release-notes.sh <version>}"
notes="$(awk -v h="## [$VERSION]" 'index($0, h) == 1 { on = 1; next } /^## \[/ { on = 0 } on' CHANGELOG.md)"
# A match, not ${notes//[[:space:]]/}: in bash 3.2 with a UTF-8 locale that substitution takes minutes on a long section.
[[ $notes =~ [^[:space:]] ]] || { echo "No changelog entry for $VERSION" >&2; exit 1; }
printf '%s\n' "$notes"
