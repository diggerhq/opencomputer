#!/bin/sh
# ws-clone.sh <clones> <repo> <url> <filter> <branch> <setup>…
#
# Clone <url> as <clones>/<repo> (cloneRepo in src/workspaces/clones.ts): into
# .<repo>.cloning, which no repository can be named, renamed when complete, so a clone that exists is whole. Then
# its garbage collection is told never to prune (ws_keep in ws-lib.sh), and
# each <setup> command runs through `sh -c` in the clone, stopping at the first
# that fails. <filter> (`blob:none` for a partial clone) and <branch> may be
# empty. A clone already there is left as it is and its setup is not run again.
#
# Prints `<repo> ok cloned` or `<repo> ok present`; `<repo> failed <message>`
# when the clone or a setup command failed (after a failed setup the clone stays).
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 5 ] || { echo "usage: ws-clone.sh <clones> <repo> <url> <filter> <branch> <setup>…" >&2; exit 2; }
clones=$1 repo=$2 url=$3 filter=$4 branch=$5
shift 5
clone=$clones/$repo
tmp=$clones/.$repo.cloning

if [ -e "$clone/.git" ]; then
  ws_ok "$repo" present
  exit 0
fi
ws_cleanup() { rm -rf -- "$tmp"; }
rm -rf -- "$tmp"
mkdir -p -- "$clones"
if ! ws_in "$clones" git clone --quiet ${filter:+"--filter=$filter"} ${branch:+-b "$branch"} "$url" "$tmp" >/dev/null; then
  ws_failed "$repo" "$(ws_why "Command failed: git clone --quiet $url $tmp")"
  exit 0
fi
# -T: onto <clone>, never into it. An empty directory there is replaced; one
# with something in it fails the rename, and .<repo>.cloning stays until the next call.
ws_cleanup() { :; }
if ! mv -T -- "$tmp" "$clone" 2>"$ws_tmp/err"; then
  ws_failed "$repo" "$(ws_why "Command failed: mv -T $tmp $clone")"
  exit 0
fi
ws_keep "$clone"
# Setup commands are the repository's own: they run without the script's GIT_TERMINAL_PROMPT.
unset GIT_TERMINAL_PROMPT
for cmd in "$@"; do
  if ! ws_in "$clone" sh -c "$cmd" >/dev/null; then
    ws_failed "$repo" "setup \`$cmd\`: $(ws_why "Command failed: sh -c $cmd")"
    exit 0
  fi
done
ws_ok "$repo" cloned
