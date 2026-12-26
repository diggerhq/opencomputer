#!/bin/sh
# ws-standby.sh <clones> <workspace> [<repo[=base]>…]
#
# A person's standby workspace (src/host/sandbox/standby.ts): a git worktree
# of each repository at <workspace>/<repo> on a detached HEAD at
# origin/<base>, made in a helper container while the person types, with the
# paths a thread's container gives a workspace (/workspace, /clones/<repo>,
# the registry over /clones/<repo>/.git/worktrees), so that a thread's start
# moves the directories into its own place and its ws-add.sh takes the
# worktrees (`+<repo>`) with nothing to repair. <base> is the branch forks
# start from; not given, origin/HEAD (ws-lib.sh). It fetches nothing: the
# refresh that runs it fetched a moment ago.
#
# A destination that is already this clone's worktree, detached and clean, is
# moved to origin/<base> when it is not there (only the files that differ);
# one that is anything else is an error and is not touched. A worktree that
# could not be made completely is removed.
#
# The repositories are worked on at the same time, each on its own clone; the
# lines come out in the order of the arguments.
#
# Prints `<repo> ok <base> <HEAD> <made|moved|current>`, or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 2 ] || { echo "usage: ws-standby.sh <clones> <workspace> [<repo[=base]>…]" >&2; exit 2; }
clones=$1 workspace=$2
shift 2

adding=
add_cleanup() {
  [ -n "$adding" ] || return 0
  rm -rf -- "$adding"
  (cd "$clone" && git worktree prune) >/dev/null 2>&1 || :
}

one() {
  repo=${1%%=*}
  base=
  case $1 in *=*) base=${1#*=} ;; esac
  clone=$clones/$repo
  dest=$workspace/$repo
  [ -d "$clone/.git" ] && [ ! -L "$clone/.git" ] || { ws_failed "$repo" "no clone at $repo"; return 0; }
  if [ -z "$base" ]; then
    ws_base "$clone" || { ws_failed "$repo" "$(ws_why 'no default branch')"; return 0; }
    base=$ws_b
  fi
  want=$(ws_q "$clone" git rev-parse --verify --quiet "origin/$base^{commit}") || { ws_failed "$repo" "no origin/$base"; return 0; }
  if [ ! -e "$dest" ]; then
    ws_q "$clone" git worktree prune >/dev/null || { ws_failed "$repo" "$(ws_why 'Command failed: git worktree prune')"; return 0; }
    adding=$dest
    # On a partial clone this downloads the checkout's file contents.
    if ! ws_in "$clone" git worktree add --quiet --detach "$dest" "$want" >/dev/null; then
      why=$(ws_why "Command failed: git worktree add --quiet --detach $dest")
      add_cleanup
      adding=
      ws_failed "$repo" "$why"
      return 0
    fi
    adding=
    state=made
  elif ! ws_worktree_of "$dest" "$clone"; then
    ws_failed "$repo" "$dest exists but is not a worktree of $repo"
    return 0
  elif ws_q "$dest" git symbolic-ref --quiet HEAD >/dev/null; then
    ws_failed "$repo" "$dest is on a branch, not a standby's detached HEAD"
    return 0
  elif [ "$(ws_q "$dest" git rev-parse HEAD)" = "$want" ]; then
    state=current
  else
    st=$(ws_q "$dest" git status --porcelain --ignored=no) || { ws_failed "$repo" "$(ws_why 'Command failed: git status')"; return 0; }
    [ -z "$st" ] || { ws_failed "$repo" "$dest has changes"; return 0; }
    ws_in "$dest" git checkout --quiet --detach "$want" >/dev/null || { ws_failed "$repo" "$(ws_why "Command failed: git checkout --detach origin/$base")"; return 0; }
    state=moved
  fi
  head=$(ws_q "$dest" git rev-parse HEAD) || { ws_failed "$repo" "$(ws_why 'Command failed: git rev-parse HEAD')"; return 0; }
  ws_ok "$repo" "$base" "$head" "$state"
}

# Each repository in its own subshell, as in ws-add.sh; a stopped script stops them all.
jobs=
ws_cleanup() {
  [ -n "$jobs" ] || return 0
  # shellcheck disable=SC2086
  kill $jobs 2>/dev/null || :
  wait
}
n=0
for r in "$@"; do
  n=$((n + 1))
  (
    ws_tmp=$ws_tmp/$n
    mkdir "$ws_tmp"
    ws_cleanup() { add_cleanup; }
    trap ws_stop TERM INT HUP
    one "$r"
  ) >"$ws_tmp/out.$n" &
  jobs="$jobs $!"
done
i=0
for j in $jobs; do
  i=$((i + 1))
  wait "$j" || :
  cat "$ws_tmp/out.$i"
done
jobs=
