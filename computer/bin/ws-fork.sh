#!/bin/sh
# ws-fork.sh <clones> <workspace> <branch> <home> <new home> [<repo>…]
#
# Copy a thread for a fork of it (work 196; src/host/sandbox/fork-thread.ts):
# <workspace> and <home> are the source's, which is left as it is and may be at
# work. The fork's worktrees come after, from ws-add.sh.
#
# Of each repository <workspace>/<repo>: <branch> is made in the clone at the
# source's HEAD, and what the source has not committed (tracked files as they
# are, and untracked ones git does not ignore, each up to 50 MB) is a commit at
# refs/opencomputer/fork/<branch>, for ws-add.sh to lay over the new worktree
# and forget. No such ref: there was nothing uncommitted. A repository inside
# the worktree is not copied. No hook runs, and the source's index is not touched.
#
# Of the homes: stdin has a line `<path>\t<new path>` for each file or directory
# to copy, below <home> and <new home>. One that is not there is skipped. The
# last line of a .jsonl that is being written is left out.
#
# All or nothing: the branches are made last, once everything else is there, and
# none stays when one could not be. It is for a new thread: a branch of that
# name is replaced.
#
# Prints `<repo> ok <HEAD> <uncommitted 0/1>` (`-` and 0 when the source has
# deleted its worktree: there is nothing to copy) or `<repo> failed <message>`, then
# `.home ok <paths copied>` or `.home failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 5 ] || { echo "usage: ws-fork.sh <clones> <workspace> <branch> <home> <new home> [<repo>…]" >&2; exit 2; }
clones=$1 workspace=$2 branch=$3 home=$4 new_home=$5
shift 5
MAX_FILE=51200k
cat >"$ws_tmp/paths"

ref=refs/opencomputer/fork/$branch
export GIT_AUTHOR_NAME=fork GIT_AUTHOR_EMAIL=fork@localhost GIT_COMMITTER_NAME=fork GIT_COMMITTER_EMAIL=fork@localhost
# Read by the pipelines below, which run in the repository.
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_CONFIG_KEY_1=core.fsmonitor GIT_CONFIG_VALUE_1=false

repos="$*"
undo() {
  for r in $repos; do
    (cd "$clones/$r" && git update-ref -d "refs/heads/$branch"; git update-ref -d "$ref") >/dev/null 2>&1 || :
  done
}
ws_cleanup() { undo; }

# snapshot <repo>: sets head, and snap (empty when nothing is uncommitted).
snapshot() {
  dir=$workspace/$1
  snap=
  head=-
  [ -e "$dir/.git" ] || return 0
  head=$(ws_q "$dir" git rev-parse --verify HEAD) || return 1
  index=$(ws_q "$dir" git rev-parse --path-format=absolute --git-path index) || return 1
  # From the source's index, so that only changed files are read again.
  cp -- "$index" "$ws_tmp/index" 2>"$ws_tmp/err" || return 1
  GIT_INDEX_FILE=$ws_tmp/index ws_in "$dir" git add --update -- . || return 1
  # `ls-files` names a repository inside the worktree with a slash at the end.
  # shellcheck disable=SC2016
  GIT_INDEX_FILE=$ws_tmp/index ws_in "$dir" sh -c '
    set -e
    git ls-files --others --exclude-standard -z >"$1"
    { grep -zv "/\$" "$1" || :; } | sed -z "s|^|./|" | xargs -0 -r sh -c '\''find "$@" -maxdepth 0 ! -type d -size "-$0" -print0'\'' "$2" >"$1.kept"
    git update-index -z --add --stdin <"$1.kept"
  ' sh "$ws_tmp/others" "$MAX_FILE" || return 1
  tree=$(GIT_INDEX_FILE=$ws_tmp/index ws_q "$dir" git write-tree) || return 1
  was=$(ws_q "$dir" git rev-parse 'HEAD^{tree}') || return 1
  [ "$tree" = "$was" ] || snap=$(ws_q "$dir" git commit-tree -p "$head" -m 'uncommitted, for a fork' "$tree") || return 1
}

failed=
: >"$ws_tmp/made"
for r in "$@"; do
  if snapshot "$r"; then
    printf '%s %s %s\n' "$r" "$head" "${snap:--}" >>"$ws_tmp/made"
  else
    ws_failed "$r" "$(ws_why 'its changes could not be read')"
    failed=1
  fi
done
[ -z "$failed" ] || { ws_failed .home 'not copied: a repository failed'; exit 0; }

n=0
while IFS=$ws_tab read -r from to; do
  [ -n "$from" ] && [ -e "$home/$from" ] || continue
  dest=$new_home/$to
  mkdir -p -- "$(dirname "$dest")"
  rm -rf -- "$dest"
  if ! ws_in / cp -a -- "$home/$from" "$dest"; then
    ws_failed .home "$(ws_why "$from could not be copied")"
    rm -rf -- "$dest"
    exit 0
  fi
  case $dest in *.jsonl) [ -z "$(tail -c 1 -- "$dest")" ] || sed -i '$d' "$dest" ;; esac
  n=$((n + 1))
done <"$ws_tmp/paths"

while read -r r head snap; do
  [ "$head" != - ] || continue
  if ! ws_q "$clones/$r" git update-ref "refs/heads/$branch" "$head" ||
    { [ "$snap" != - ] && ! ws_q "$clones/$r" git update-ref "$ref" "$snap"; }; then
    ws_failed "$r" "$(ws_why 'its branch could not be made')"
    undo
    ws_failed .home 'not used: a repository failed'
    exit 0
  fi
done <"$ws_tmp/made"
while read -r r head snap; do
  [ "$snap" = - ] && u=0 || u=1
  ws_ok "$r" "$head" "$u"
done <"$ws_tmp/made"
ws_ok .home "$n"
