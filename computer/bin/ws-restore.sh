#!/bin/sh
# ws-restore.sh <workspace> <thread> <repo>=<snapshot>:<head>:<branch>…
#
# Work 183: the second half of bringing back a thread whose workspace was
# pruned, in the thread's container, after ws-add.sh made its worktrees and
# ws-restore-fetch.sh fetched each snapshot into
# <workspace>/.oc-restore/<repo>.git. For each repository: fetch the snapshot
# from there, put the worktree on <branch> at <head> (detached when <branch> is
# `-`, or when that branch is somewhere else), and lay the snapshot's tree over
# it as changes not staged, new files untracked: the worktree as it was after
# the thread's last turn. The scratch repository is removed.
#
# A worktree that has changes of its own is left as it is: nothing is
# overwritten. No credential is here; this runs as the session, like a
# checkout the session would make itself.
#
# Prints `<repo> ok <branch|-> <head>` or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 3 ] || { echo "usage: ws-restore.sh <workspace> <thread> <repo>=<snapshot>:<head>:<branch>…" >&2; exit 2; }
workspace=$1 thread=$2
shift 2
case $thread in *[!A-Za-z0-9._-]* | '' | .*) echo "ws-restore.sh: bad thread key" >&2; exit 2 ;; esac

restore() {
  repo=$1 snap=$2 head=$3 branch=$4 wt=$5 bare=$6
  [ -d "$bare" ] || { ws_failed "$repo" "the snapshot was not fetched"; return; }
  [ -z "$(ws_q "$wt" git status --porcelain)" ] || { ws_failed "$repo" "the worktree has changes; left as it is"; return; }
  ws_in "$wt" git fetch --quiet --no-tags "$bare" "refs/threads/$thread" || { ws_failed "$repo" "$(ws_why 'could not fetch the snapshot')"; return; }
  [ "$(ws_q "$wt" git rev-parse FETCH_HEAD)" = "$snap" ] || { ws_failed "$repo" "fetched something other than the snapshot"; return; }
  [ "$snap" = "$head" ] || [ "$(ws_q "$wt" git rev-parse "$snap^")" = "$head" ] || { ws_failed "$repo" "the snapshot's parent is not its HEAD"; return; }
  cur=$(ws_q "$wt" git symbolic-ref --quiet --short HEAD) || cur=-
  if [ "$branch" != - ] && ! ws_q "$wt" git check-ref-format --branch "$branch" >/dev/null; then branch=-; fi
  if [ "$branch" = - ]; then
    ws_in "$wt" git checkout --quiet --detach "$head" || { ws_failed "$repo" "$(ws_why 'could not check out HEAD')"; return; }
  elif [ "$branch" = "$cur" ]; then
    ws_in "$wt" git reset --quiet --hard "$head" || { ws_failed "$repo" "$(ws_why 'could not reset the branch')"; return; }
  elif ! ws_q "$wt" git show-ref --verify --quiet "refs/heads/$branch"; then
    ws_in "$wt" git checkout --quiet -b "$branch" "$head" || { ws_failed "$repo" "$(ws_why 'could not make the branch')"; return; }
  elif [ "$(ws_q "$wt" git rev-parse "refs/heads/$branch")" = "$head" ] && ws_in "$wt" git checkout --quiet "$branch"; then
    :
  else
    # The branch has moved on, or another worktree has it: HEAD as it was, detached; the branch is not touched.
    ws_in "$wt" git checkout --quiet --detach "$head" || { ws_failed "$repo" "$(ws_why 'could not check out HEAD')"; return; }
    branch=-
  fi
  if [ "$snap" != "$head" ]; then
    # The snapshot's tree into the index and the worktree, then the index back to HEAD: changes not staged, new files untracked.
    ws_in "$wt" git read-tree --reset -u "$snap" && ws_in "$wt" git reset --quiet ||
      { ws_failed "$repo" "$(ws_why 'could not lay the snapshot over HEAD')"; return; }
  fi
  ws_ok "$repo" "$branch" "$head"
}

for arg in "$@"; do
  repo=${arg%%=*} rest=${arg#*=}
  snap=${rest%%:*} rest=${rest#*:}
  head=${rest%%:*} branch=${rest#*:}
  case $repo in *[!A-Za-z0-9._-]* | '' | .*) ws_failed "?" "bad repository name"; continue ;; esac
  case $snap$head in *[!0-9a-f]* | '') ws_failed "$repo" "bad snapshot"; continue ;; esac
  bare=$workspace/.oc-restore/$repo.git
  restore "$repo" "$snap" "$head" "$branch" "$workspace/$repo" "$bare"
  rm -rf -- "$bare"
done
rmdir "$workspace/.oc-restore" 2>/dev/null || :
