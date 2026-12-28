#!/bin/sh
# ws-snapshot.sh [--turn=<n>] <workspace> <thread> <worktree>…
#
# Work 183: after a turn, push to the organization's private mirror of each
# repository on Code.Storage only what GitHub does not have: the files of the
# worktree that differ from its base, the newest commit of HEAD's first-parent
# line that the remote branches hold. What the worktree has is tracked
# changes, new files git does not ignore and the commits not pushed anywhere,
# all as files. Gitignored files (.env, keys, local databases) never leave.
# The branch itself is never touched: pushing it stays the person's call.
#
# The snapshot is two commits at `refs/threads/<thread>`, linked to nothing
# of the repository's history: the first, with no parent, has a file (empty)
# at each path the worktree deleted; the second, on it, has every file it
# changed or added, and names the base. The base plus the one and minus the
# other is the worktree (ws-restore.sh). Each run replaces the thread's ref. A
# worktree with nothing beyond its base pushes nothing: its snapshot is the
# base, which GitHub has.
#
# Every <worktree> is a path below <workspace>, as for ws-inspect.sh. A
# worktree whose origin is not on GitHub is skipped (`none`).
#
# Nothing a session can configure runs here, since this script holds the
# mirror's credential: the worktree's git configuration is read for nothing
# but HEAD, branch, remote branches and object directory (no file system
# monitor, no hook), and the trees are built and pushed from a throwaway
# repository whose objects are borrowed from the clone (alternates) and whose
# configuration is this script's, so no filter driver, `insteadOf`,
# credential helper or proxy a session wrote applies. Nothing is written to
# the worktree or its clone.
#
# A new file over SNAP_MAX_FILE_KB (default 5120) is left out and counted.
#
# With --turn=<n> (the thread's turn count; or SNAP_TURN=<n>), a pushed
# snapshot also goes to `refs/thread-turns/<thread>/<n, 6 digits>`, in the
# same push: every turn's changes stay in the mirror, so any turn can be
# brought back.
#
# Prints `<n> ok <snapshot sha|none> <head sha> <branch> <left out> <base sha>`
# (branch `-` when detached, base `-` when GitHub has no commit of HEAD's
# line) or `<n> failed <message>`, <n> the worktree's position.
set -eu
. "$(dirname "$0")/ws-lib.sh"
turn=${SNAP_TURN:-}
case ${1:-} in --turn=*) turn=${1#--turn=}; shift ;; esac
[ $# -ge 3 ] || { echo "usage: ws-snapshot.sh [--turn=<n>] <workspace> <thread> <worktree>…" >&2; exit 2; }
workspace=$1 thread=$2
shift 2
case $thread in *[!A-Za-z0-9._-]* | '' | .*) echo "ws-snapshot.sh: bad thread key" >&2; exit 2 ;; esac
max_kb=${SNAP_MAX_FILE_KB:-5120}
case $turn in '') ;; *[!0-9]*) echo "ws-snapshot.sh: bad SNAP_TURN" >&2; exit 2 ;; *) turn=$(printf '%06d' "$turn") ;; esac
helper=$(dirname "$0")/git-credential-slack-presence
wtgit='git -c core.fsmonitor=false -c core.hooksPath=/dev/null --no-optional-locks'
# Only this configuration: no system or global file, the repository's own is ours.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=OpenComputer GIT_AUTHOR_EMAIL=computer@opencomputer.dev
export GIT_COMMITTER_NAME=OpenComputer GIT_COMMITTER_EMAIL=computer@opencomputer.dev

n=0
for repo in "$@"; do
  n=$((n + 1))
  wt=$workspace/$repo
  origin=$(ws_q "$wt" $wtgit remote get-url origin) || origin=
  full=$(printf '%s' "$origin" | sed -n 's#^https://github\.com/\([A-Za-z0-9-]*/[A-Za-z0-9_.-]*\)$#\1#p' | sed 's/\.git$//')
  head=$(ws_q "$wt" $wtgit rev-parse --verify --quiet HEAD) || head=
  if [ -z "$full" ] || [ -z "$head" ]; then ws_ok "$n" none - - 0 -; continue; fi
  branch=$(ws_q "$wt" $wtgit symbolic-ref --quiet --short HEAD) || branch=-
  objects=$(ws_q "$wt" $wtgit rev-parse --path-format=absolute --git-path objects) || { ws_failed "$n" "$(ws_why 'no object directory')"; continue; }
  common=$(ws_q "$wt" $wtgit rev-parse --path-format=absolute --git-common-dir) || common=

  bare=$ws_tmp/r$n
  git init --quiet --bare "$bare"
  printf '%s\n' "$objects" >"$bare/objects/info/alternates"
  # What the clone excludes is data, not configuration: kept, so it stays on the VM too.
  [ -n "$common" ] && [ -f "$common/info/exclude" ] && cp "$common/info/exclude" "$bare/info/exclude"
  g="git --git-dir=$bare --work-tree=$wt -c core.hooksPath=/dev/null -c core.fsmonitor=false"
  export GIT_INDEX_FILE=$bare/snap-index

  if ! { ws_q "$wt" $g read-tree "$head" && ws_q "$wt" $g add --update -- . ; }; then
    ws_failed "$n" "$(ws_why 'could not read the worktree')"; unset GIT_INDEX_FILE; continue
  fi
  # New files git does not ignore, under the size limit; symbolic links are kept as links.
  ws_q "$wt" $g ls-files -z --others --exclude-standard >"$ws_tmp/new" || :
  : >"$ws_tmp/keep"
  left=0
  if [ -s "$ws_tmp/new" ]; then
    (cd "$wt" && sed -z 's#^#./#' "$ws_tmp/new" |
      xargs -0 -r sh -c 'k=$1; shift; find "$@" -maxdepth 0 \( -type l -o \( -type f -size -"$k"k \) \) -print0' sh "$((max_kb + 1))") >"$ws_tmp/keep" 2>/dev/null || :
    total=$(tr -cd '\0' <"$ws_tmp/new" | wc -c)
    kept=$(tr -cd '\0' <"$ws_tmp/keep" | wc -c)
    left=$((total - kept))
  fi
  if [ -s "$ws_tmp/keep" ] && ! ws_q "$wt" $g --literal-pathspecs add --pathspec-from-file="$ws_tmp/keep" --pathspec-file-nul; then
    ws_failed "$n" "$(ws_why 'could not add new files')"; unset GIT_INDEX_FILE; continue
  fi
  tree=$(ws_q "$wt" $g write-tree) || { ws_failed "$n" "$(ws_why 'could not write the tree')"; unset GIT_INDEX_FILE; continue; }
  # The base: the oldest commit of HEAD's first-parent line that no remote branch holds, then its parent.
  first=$(ws_q "$wt" $wtgit rev-list --first-parent "$head" --not --remotes=origin | tail -n 1) || first=
  if [ -z "$first" ]; then
    base=$head
  else
    base=$(ws_q "$wt" $wtgit rev-parse --verify --quiet "$first^") || base=
  fi
  if [ -n "$base" ] && [ "$tree" = "$(git --git-dir="$bare" rev-parse "$base^{tree}")" ]; then
    unset GIT_INDEX_FILE
    ws_ok "$n" "$base" "$head" "$branch" "$left" "$base"; continue
  fi
  # What changed or was added, as the tree has it; what was deleted, as empty files. No blob of the base is read.
  from=4b825dc642cb6eb9a060e54bf8d69288fbee4904 # the empty tree
  [ -z "$base" ] || from=$base^{tree}
  ws_q "$wt" $g diff-tree -r -z --no-renames --name-only --diff-filter=AMT "$from" "$tree" >"$ws_tmp/changed" &&
    ws_q "$wt" $g diff-tree -r -z --no-renames --name-only --diff-filter=D "$from" "$tree" >"$ws_tmp/deleted" &&
    empty=$(git --git-dir="$bare" hash-object -w --stdin </dev/null) &&
    sed -z "s#^#100644 $empty\t#" "$ws_tmp/deleted" >"$ws_tmp/gone" &&
    ws_q "$wt" $g read-tree --empty &&
    $g update-index -z --index-info <"$ws_tmp/gone" 2>"$ws_tmp/err" &&
    gone=$(ws_q "$wt" $g write-tree) &&
    ws_q "$wt" $g read-tree --empty &&
    { [ ! -s "$ws_tmp/changed" ] || ws_q "$wt" $g --literal-pathspecs reset --quiet "$tree" --pathspec-from-file="$ws_tmp/changed" --pathspec-file-nul; } &&
    kept=$(ws_q "$wt" $g write-tree) ||
    { ws_failed "$n" "$(ws_why 'could not write what changed')"; unset GIT_INDEX_FILE; continue; }
  unset GIT_INDEX_FILE
  # Dated as HEAD: the same changes are the same snapshot, which a push does not send again.
  GIT_AUTHOR_DATE=$(git --git-dir="$bare" show -s --format=%cI "$head") && export GIT_AUTHOR_DATE GIT_COMMITTER_DATE=$GIT_AUTHOR_DATE
  snap=$(printf 'Thread %s: what its worktree deleted after a turn\n' "$thread" | git --git-dir="$bare" commit-tree "$gone") &&
    snap=$(printf 'Thread %s: what its worktree changed or added after a turn\n\nBase: %s\nHead: %s\n' "$thread" "${base:--}" "$head" |
      git --git-dir="$bare" commit-tree "$kept" -p "$snap") || {
    ws_failed "$n" "could not commit the snapshot"; continue
  }

  remote=$(SP_TOKEN_SOCKET=${SP_TOKEN_SOCKET:-} "$helper" thread-mirror-remote "$full") || remote=
  case $remote in https://*.code.storage/threads-*.git) ;; *) ws_failed "$n" "no thread mirror for $full"; continue ;; esac
  if ws_in "$bare" git -c credential.helper= -c "credential.helper=$helper thread-mirror $full" -c credential.useHttpPath=true \
    push --quiet --force --no-verify "$remote" "$snap:refs/threads/$thread" ${turn:+"$snap:refs/thread-turns/$thread/$turn"}; then
    ws_ok "$n" "$snap" "$head" "$branch" "$left" "${base:--}"
  else
    ws_failed "$n" "$(ws_why "Command failed: git push to the thread mirror of $full")"
  fi
done
