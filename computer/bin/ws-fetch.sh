#!/bin/sh
# ws-fetch.sh <clones> <repo> <url> <branch>…
#
# Fetch these branches of origin, at <url> from the definition (ws_clone in
# ws-lib.sh), into <clones>/<repo>, and nothing else: no tags, no prune, as
# fast as a fetch gets (forkFetch in src/workspaces/fork.ts, which asks for the
# branch a fork starts from). With no <branch>, every branch.
#
# Prints `<repo> ok` or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 3 ] || { echo "usage: ws-fetch.sh <clones> <repo> <url> <branch>…" >&2; exit 2; }
clones=$1 repo=$2 url=$3
shift 3
# As full refs: a name the clone told the host is never an option of git's.
for b in "$@"; do
  shift
  set -- "$@" "refs/heads/$b"
done
if ! ws_clone "$clones/$repo" "$url"; then
  ws_failed "$repo" "$(ws_why "no clone at $repo")"
elif [ -n "$ws_foreign" ]; then
  ws_failed "$repo" "$ws_foreign"
elif ws_in "$clones/$repo" git fetch --quiet --no-prune --no-tags --no-recurse-submodules --end-of-options origin "$@" >/dev/null; then
  ws_ok "$repo"
else
  ws_failed "$repo" "$(ws_why "Command failed: git fetch --quiet --no-tags origin $*")"
fi
