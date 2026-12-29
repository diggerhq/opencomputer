#!/bin/sh
# ws-forget.sh <clones> <branch> <repo>…
#
# Delete <branch> from each clone <clones>/<repo>, merged or not (pruneFork in
# src/workspaces/prune.ts, once the branch's worktree is gone). A clone that
# has no such branch is `ok`: there is nothing left to forget.
#
# Prints `<repo> ok` or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 2 ] || { echo "usage: ws-forget.sh <clones> <branch> <repo>…" >&2; exit 2; }
clones=$1 branch=$2
shift 2
ws_quick=10 # of the 30 s the helper has
for repo in "$@"; do
  clone=$clones/$repo rc=0
  if ! ws_clone "$clone"; then
    ws_failed "$repo" "$(ws_why "no clone at $repo")"
    continue
  fi
  ws_q "$clone" git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null || rc=$?
  if [ "$rc" = 1 ]; then
    if ws_gone "$clone" "refs/heads/$branch"; then ws_ok "$repo"; else ws_failed "$repo" "$(ws_why "could not read refs/heads/$branch")"; fi
  elif [ "$rc" != 0 ]; then
    ws_failed "$repo" "$(ws_why "Command failed: git rev-parse refs/heads/$branch")"
  elif ws_q "$clone" git branch -D -- "$branch" >/dev/null; then
    # What a session's `git push -u` wrote about it.
    GIT_DIR=$ws_tmp/none timeout 10 git config --file "$ws_common/config" --remove-section "branch.$branch" 2>/dev/null </dev/null || :
    ws_ok "$repo"
  else
    ws_failed "$repo" "$(ws_why "Command failed: git branch -D $branch")"
  fi
done
