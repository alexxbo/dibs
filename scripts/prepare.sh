#!/bin/sh
# npm runs this for an install from git, npm ci and npm pack. For a global install from git, npm runs it in a clone where
# it installed nothing: the inner install inherits --global. So install the build tools here when they are missing.
set -eu
[ -d node_modules/@types/node ] || npm install --global=false --no-save --ignore-scripts --no-audit --no-fund
npm run build
