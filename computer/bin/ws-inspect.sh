#!/bin/sh
# ws-inspect.sh [--only=state|ignored] <clones> <workspace> <worktree>…
#
# What the host asks of a workspace's worktrees before it removes anything
# (pruneFork in src/workspaces/prune.ts, pruneArtifacts in idle.ts). Each
# <worktree> is a path below <workspace>: a repository's name, or `.wt/<name>`
# for one an agent added. Read-only: nothing here writes to a worktree, not
# even its index (--no-optional-locks: a refreshed index would look like use).
# Nothing the worktree's configuration names is run either, nor its
# submodules' (a session writes both): git reads neither (ws_view in ws-lib.sh).
#
# state:   whether it has uncommitted changes (`dirty`, also when git cannot
#          say), the number of commits on no remote (-1: cannot count; not
#          counted, `-`, when dirty), its branch (empty when detached) and its
#          clone's git directory.
# ignored: of the directories named on stdin, one `<n><TAB><path below the
#          n-th worktree>` per line, the ones git ignores (tracked files are
#          never ignored).
#
# Nothing a session named is printed: a directory's name may hold a tab, which
# would read as another field. A worktree is answered by its position among
# the arguments and a directory by its line on stdin, both from 1. A path with
# a tab or a newline cannot be asked about; the caller leaves those out.
#
# Prints `<n> ok <dirty|clean> <unpushed> <branch> <git dir> <ignored line>…`;
# with --only=ignored the four state fields are `-`, with --only=state stdin is not read.
set -eu
. "$(dirname "$0")/ws-lib.sh"
only=
case ${1:-} in --only=*) only=${1#--only=}; shift ;; esac
[ $# -ge 2 ] || { echo "usage: ws-inspect.sh [--only=state|ignored] <clones> <workspace> <worktree>…" >&2; exit 2; }
workspace=$2
shift 2

# clean <dir>: nothing in it is uncommitted, its submodules included. Git would
# look into those itself, with their own configuration: each gets its own view.
clean() (
  ws_view "$1" || exit 1
  changes=$(ws_q "$1" git --no-optional-locks status --porcelain --no-renames --ignore-submodules=dirty) && [ -z "$changes" ] || exit 1
  list=$(mktemp "$ws_tmp/links.XXXXXX")
  ws_q "$1" git ls-files --stage >"$list" || exit 1
  sed -n "s/^160000 [^$ws_tab]*$ws_tab//p" "$list" >"$list.sub"
  real=$(cd "$1" && pwd -P) || exit 1
  while IFS= read -r link; do
    case $link in '"'*) exit 1 ;; esac # a name git had to quote: not looked into, so not called clean
    [ -e "$1/$link/.git" ] || continue
    # One reached through a link is another directory, or this one again without end.
    [ "$(cd "$1/$link" && pwd -P)" = "$real/$link" ] || exit 1
    clean "$1/$link" || exit 1
  done <"$list.sub"
)

if [ "$only" = state ]; then : >"$ws_tmp/dirs"; else cat >"$ws_tmp/dirs"; fi

# Both a worktree git cannot answer for, and the next one, within the helper's minute.
ws_quick=20
n=0
for repo in "$@"; do
  n=$((n + 1))
  wt=$workspace/$repo
  state=- unpushed=- branch=- common=- rc=0
  ws_view "$wt" || : # git then finds no repository: dirty, nothing ignored
  if [ "$only" != ignored ]; then
    state=dirty
    branch=$(ws_branch "$wt") || rc=$?
    # A branch git gives no answer for: neither would it for the rest.
    if [ "$rc" != 124 ] && clean "$wt"; then
      state=clean
      unpushed=$(ws_q "$wt" git rev-list --count HEAD --not --remotes) || unpushed=-1
    fi
    common=$ws_common
  fi
  set -- "$state" "$unpushed" "$branch" "$common"
  line=0
  [ "$rc" = 124 ] || while IFS=$ws_tab read -r of rel; do
    line=$((line + 1))
    [ "$of" = "$n" ] && [ -n "$rel" ] || continue
    # check-ignore exits 0 only for an ignored path. One that hangs would for every other path too.
    rc=0
    ws_q "$wt" git check-ignore -q -- "$rel" || rc=$?
    case $rc in 0) set -- "$@" "$line" ;; 124) break ;; esac
  done <"$ws_tmp/dirs"
  ws_ok "$n" "$@"
done
