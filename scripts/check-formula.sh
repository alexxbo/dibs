#!/usr/bin/env bash
# Installs a formula with Homebrew from a throwaway tap, then runs its test and audit: check-formula.sh <formula.rb>.
# Only for a GitHub runner: it leaves dibs, its Node and the tap in that machine's Homebrew.
set -euo pipefail
(( $# == 1 )) && [[ -f "$1" ]] || { echo "usage: $0 <formula.rb>" >&2; exit 2; }
[[ "${GITHUB_ACTIONS:-}" == true ]] || { echo "$0 changes this machine's Homebrew: it runs on a GitHub runner only" >&2; exit 2; }
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1
brew tap-new --no-git dibs/check
cp "$1" "$(brew --repository dibs/check)/Formula/dibs.rb"
# Homebrew loads a third-party formula only from a trusted tap; an older brew has no such command. grep reads to the end,
# because grep -q would close the pipe on brew and pipefail would report that.
if brew commands --quiet | grep -x trust > /dev/null; then brew trust --tap dibs/check; fi
brew install dibs/check/dibs
brew test dibs/check/dibs
brew audit dibs/check/dibs
