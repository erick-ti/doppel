#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    echo "usage: vercel-npm.sh ci|build" >&2
    exit 64
fi
case "$1" in
    ci|build) operation=$1 ;;
    *) echo "usage: vercel-npm.sh ci|build" >&2; exit 64 ;;
esac
cd "$(dirname "$0")/.."
project_dir=$PWD
npm_version=$(node scripts/check-runtime.mjs --vercel-bootstrap)
# Check the lockfile and .npmrc before downloading npm for an install.
if [ "$operation" = ci ]; then
    node scripts/check-install-policy.mjs
fi
bootstrap=$(mktemp -d "${TMPDIR:-/tmp}/doppel-npm.XXXXXXXX")
trap 'rm -rf "$bootstrap"' 0
trap 'exit 130' INT
trap 'exit 143' HUP TERM

# The provider npm must not read the app's exact devEngines before switching.
# Keep ignore-scripts in this separate process, not an npm exec child environment.
: > "$bootstrap/user.npmrc"
: > "$bootstrap/global.npmrc"
(
    cd "$bootstrap"
    npm --prefix="$bootstrap" --userconfig="$bootstrap/user.npmrc" --globalconfig="$bootstrap/global.npmrc" install --ignore-scripts --no-audit --no-fund --package-lock=false --save=false --registry=https://registry.npmjs.org/ "npm@$npm_version"
)
PATH="$bootstrap/node_modules/.bin:$PATH"
export PATH
cd "$project_dir"
node scripts/check-runtime.mjs --vercel
case "$operation" in
    ci) npm --ignore-scripts=false --strict-allow-scripts=true --dangerously-allow-all-scripts=false --workspaces=false ci ;;
    build) npm --ignore-scripts=false --strict-allow-scripts=true --dangerously-allow-all-scripts=false run build ;;
esac
