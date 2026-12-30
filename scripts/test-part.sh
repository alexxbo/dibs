#!/bin/bash
# Prints the test files of one of the two parts that CI runs on two machines, one file on a line.
# Part 1 is the list below and part 2 is every other file, so a new test file runs without an edit here, and no file can
# be in both or in neither. The list makes the two parts take about the same time with three test files at once, as on a
# GitHub macOS Intel runner: move a file when the parts drift apart.
set -euo pipefail

first=(
  device-shutdown discovery-cli emulator-restart failed-boots failed-shutdowns helpers hook inventory lifecycle lifetime
  locks migration npm-test owner-refusals pools renames run-take selfupdate unfinished-boots
)

case ${1-} in
  1)
    for name in "${first[@]}"; do
      file=test/$name.test.ts
      [[ -f $file ]] || { echo "test-part.sh lists $file, which does not exist." >&2; exit 1; }
      echo "$file"
    done ;;
  2)
    for file in test/*.test.ts; do
      name=${file#test/}
      [[ " ${first[*]} " == *" ${name%.test.ts} "* ]] || echo "$file"
    done ;;
  *)
    echo 'usage: test-part.sh 1|2' >&2
    exit 1 ;;
esac
