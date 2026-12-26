#!/bin/sh
# npm runs this for an install from git, npm ci and npm pack. For a global install from git, npm runs it in a clone where
# it installed nothing: the inner install inherits --global. So install the build tools here when they are missing.
set -eu
# A global install from git without --install-links leaves the dibs command linked into this clone, which npm then
# deletes. Fail here, so the install does not look done.
case $PWD in
  */_cacache/tmp/git-clone*)
    if [ "${npm_config_global-}" = true ] && [ "${npm_config_install_links-}" != true ]; then
      echo 'dibs: a global install from git needs --install-links (npm 12 and later also need --allow-git=all):' >&2
      echo '  npm install -g --install-links --allow-git=all git+https://github.com/alexxbo/dibs.git' >&2
      exit 1
    fi ;;
esac
[ -d node_modules/@types/node ] || npm install --global=false --no-save --ignore-scripts --no-audit --no-fund
npm run build
