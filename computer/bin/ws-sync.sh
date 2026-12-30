#!/bin/sh
# ws-sync.sh [--only=base|fetch|forward] <clones> <repo> [<base> [<url>]]
#
# Keep the clone <clones>/<repo> current (syncRepo and fastForward in
# src/workspaces/housekeep.ts, defaultBranch in clones.ts): fetch origin with
# --prune (after ws_keep in ws-lib.sh, so that no garbage collection prunes),
# then fast-forward the clone's own checkout of <base>. <base> is the branch
# forks start from; empty or absent, origin/HEAD (asked of the remote when the
# clone does not know it). <url> is the remote, from the definition: a step
# that reaches it needs it, since what the clone says is not used (ws_view).
# A clone whose own origin is another repository is neither fetched nor moved:
# `failed`, with that as the message; its base is still told.
#
# The checkout is only ever fast-forwarded: never when it is on another
# branch, has local changes or has diverged. A fetch that fails does not stop
# the fast-forward to what was fetched before.
#
# The host runs the steps apart, because each holds a different lock there:
#   --only=base     prints `<repo> ok <base>`
#   --only=fetch    prints `<repo> ok`
#   --only=forward  prints `<repo> ok <moved|current|kept> <origin/base, short> <why kept>`
# With no --only all run and the line is that of `forward`, its last field
# also naming a failed fetch (`fetch: …; …`). `<repo> failed <message>` when a
# step that was asked for alone failed, or the base is not known.
set -eu
. "$(dirname "$0")/ws-lib.sh"
only=
case ${1:-} in --only=*) only=${1#--only=}; shift ;; esac
[ $# -ge 2 ] || { echo "usage: ws-sync.sh [--only=base|fetch|forward] <clones> <repo> [<base> [<url>]]" >&2; exit 2; }
clones=$1 repo=$2 b=${3:-} url=${4:-}
clone=$clones/$repo

ws_clone "$clone" "$url" || { ws_failed "$repo" "$(ws_why "no clone at $repo")"; exit 0; }

if [ -z "$b" ] && [ "$only" != fetch ]; then
  ws_base "$clone" || { ws_failed "$repo" "$(ws_why 'no default branch')"; exit 0; }
  b=$ws_b
fi
[ "$only" != base ] || { ws_ok "$repo" "$b"; exit 0; }
[ -z "$ws_foreign" ] || { ws_failed "$repo" "$ws_foreign"; exit 0; }

problem=
if [ "$only" != forward ]; then
  ws_keep "$clone"
  if ! ws_in "$clone" git fetch --quiet $ws_prune --no-recurse-submodules origin >/dev/null; then
    why=$(ws_why 'Command failed: git fetch --quiet --prune origin')
    [ "$only" != fetch ] || { ws_failed "$repo" "$why"; exit 0; }
    problem="fetch: $why"
  fi
  [ "$only" != fetch ] || { ws_ok "$repo"; exit 0; }
fi

# Sets state (moved, current, kept) and, when kept, why.
forward() {
  why=
  state=kept
  rc=0
  cur=$(ws_branch "$clone") || rc=$?
  [ "$rc" -le 1 ] || { why="fast-forward: $(ws_why 'Command failed: git symbolic-ref HEAD')"; return 0; }
  rc=0
  if [ "$cur" != "$b" ]; then
    why="checkout is on ${cur:-a detached HEAD}, not $b; not fast-forwarded"
    return 0
  fi
  changes=$(ws_q "$clone" git --no-optional-locks status --porcelain --ignore-submodules=dirty) || { why="fast-forward: $(ws_why 'Command failed: git status --porcelain')"; return 0; }
  if [ -n "$changes" ]; then
    why='checkout has local changes; not fast-forwarded'
    return 0
  fi
  head=$(ws_q "$clone" git rev-parse HEAD) || { why="fast-forward: $(ws_why 'Command failed: git rev-parse HEAD')"; return 0; }
  remote=$(ws_q "$clone" git rev-parse --verify "refs/remotes/origin/$b") || { why="fast-forward: $(ws_why "Command failed: git rev-parse origin/$b")"; return 0; }
  if [ "$head" = "$remote" ]; then
    state=current
    return 0
  fi
  ws_q "$clone" git merge-base --is-ancestor "$head" "$remote" || rc=$?
  case $rc in
    0) ;;
    1) why="$b has diverged from origin/$b; not fast-forwarded"; return 0 ;;
    *) why="fast-forward: $(ws_why 'Command failed: git merge-base --is-ancestor')"; return 0 ;;
  esac
  # The view has a copy of HEAD: a branch switched to since would get this one's files.
  timeout 10 cmp -s "$ws_common/HEAD" "$GIT_DIR/HEAD" </dev/null 2>/dev/null || rc=$?
  case $rc in
    0) ;;
    1) why='checkout changed branch meanwhile; not fast-forwarded'; return 0 ;;
    *) why='fast-forward: HEAD could not be read again'; return 0 ;;
  esac
  # Downloads file contents on a partial clone, so it can take as long as a fetch.
  ws_in "$clone" git merge --ff-only --quiet "$remote" >/dev/null || {
    why="fast-forward: $(ws_why "Command failed: git merge --ff-only --quiet origin/$b")"
    return 0
  }
  state=moved
}
forward
short=$(ws_q "$clone" git rev-parse --short --verify "refs/remotes/origin/$b") || short=
[ -z "$why" ] || problem=${problem:+$problem; }$why
ws_ok "$repo" "$state" "$short" "$problem"
