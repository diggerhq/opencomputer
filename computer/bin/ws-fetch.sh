#!/bin/sh
# ws-fetch.sh <clones> <repo> <url> <ref>…
#
# Fetch these refs of origin, at <url> from the definition (ws_view in
# ws-lib.sh), into <clones>/<repo>, and nothing else: no tags, no prune, as
# fast as a fetch gets (forkFetch in src/workspaces/fork.ts, which asks for the
# branch a fork starts from). With no <ref>, every branch.
#
# Prints `<repo> ok` or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 3 ] || { echo "usage: ws-fetch.sh <clones> <repo> <url> <ref>…" >&2; exit 2; }
clones=$1 repo=$2 url=$3
shift 3
if ws_view "$clones/$repo" "$url" && ws_in "$clones/$repo" git fetch --quiet --no-tags --no-recurse-submodules origin "$@" >/dev/null; then
  ws_ok "$repo"
else
  ws_failed "$repo" "$(ws_why "Command failed: git fetch --quiet --no-tags origin $*")"
fi
