#!/bin/sh
# ws-snapshot.sh [--turn=<n>] <workspace> <thread> <worktree>=<url>…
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
# Every <worktree> is a path below <workspace>, as for ws-inspect.sh, and
# <url> its repository's remote in the definition: which mirror it goes to is
# never the clone's word. One that is not on GitHub, or no longer in the
# definition (an empty <url>), is skipped (`none`).
#
# Nothing a session can configure runs here, since this script holds the
# mirror's credential: HEAD, branch, remote branches and object directory are
# read without the worktree's git configuration (ws_view in ws-lib.sh), and the
# trees are built and pushed from a throwaway repository whose objects are
# borrowed from the clone (alternates) and whose configuration is this
# script's, so no filter driver, `insteadOf`, credential helper or proxy a
# session wrote applies. Nothing is written to the worktree or its clone.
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
# line) or `<n> failed <message>`, <n> the worktree's position. `none` is for
# what has no snapshot: no git directory, no commit, no mirror. One that could
# not be read is `failed`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
turn=${SNAP_TURN:-}
case ${1:-} in --turn=*) turn=${1#--turn=}; shift ;; esac
[ $# -ge 3 ] || { echo "usage: ws-snapshot.sh [--turn=<n>] <workspace> <thread> <worktree>=<url>…" >&2; exit 2; }
workspace=$1 thread=$2
shift 2
case $thread in *[!A-Za-z0-9._-]* | '' | .*) echo "ws-snapshot.sh: bad thread key" >&2; exit 2 ;; esac
max_kb=${SNAP_MAX_FILE_KB:-5120}
case $turn in '') ;; *[!0-9]*) echo "ws-snapshot.sh: bad SNAP_TURN" >&2; exit 2 ;; *) turn=$(printf '%06d' "$turn") ;; esac
helper=$(dirname "$0")/git-credential-slack-presence
# Only this configuration: no system or global file, the repository's own is ours.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=OpenComputer GIT_AUTHOR_EMAIL=computer@opencomputer.dev
export GIT_COMMITTER_NAME=OpenComputer GIT_COMMITTER_EMAIL=computer@opencomputer.dev

# Reading a large worktree takes long; the helper has ten minutes.
ws_quick=240
# Git on the worktree, from its view, and on the throwaway repository with the worktree's files.
of_wt() { ws_q "$wt" git --git-dir="$view" --work-tree="$wt" --no-optional-locks "$@"; }
of_snap() { ws_q "$wt" git --git-dir="$bare" --work-tree="$wt" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
# The same with this script's input, which ws_q does not give; without an answer in time it says nothing.
in_snap() { (cd "$wt" && exec timeout "$ws_quick" git --git-dir="$bare" --work-tree="$wt" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@") 2>"$ws_tmp/err"; }
n=0
for arg in "$@"; do
  n=$((n + 1))
  repo=${arg%%=*} full=$(ws_github "${arg#*=}")
  wt=$workspace/$repo
  # The view for reading the worktree, named where it is meant: the rest runs in the throwaway repository.
  if [ -z "$full" ]; then ws_ok "$n" none - - 0 -; continue; fi
  ws_view "$wt" || {
    why=$(ws_why 'could not read the git directory')
    case $why in 'fatal: no git directory at '*) ws_ok "$n" none - - 0 - ;; *) ws_failed "$n" "$why" ;; esac
    continue
  }
  view=$GIT_DIR
  unset GIT_DIR GIT_WORK_TREE
  rc=0
  head=$(of_wt rev-parse --verify --quiet HEAD) || rc=$?
  case $rc in
    0) ;;
    1) # No commit yet, when HEAD is on a branch that is not there; else that branch, or HEAD, is damaged.
      if on=$(of_wt symbolic-ref --quiet --no-recurse HEAD) && (export GIT_DIR="$view" && ws_gone "$wt" "$on"); then ws_ok "$n" none - - 0 -
      else ws_failed "$n" "$(ws_why 'could not read HEAD')"; fi
      continue ;;
    *) ws_failed "$n" "$(ws_why 'could not read HEAD')"; continue ;;
  esac
  branch=$(of_wt symbolic-ref --quiet HEAD) || rc=$?
  case $rc in 0) ;; 1) rc=0 branch=- ;; *) ws_failed "$n" "$(ws_why 'could not read the branch')"; continue ;; esac
  branch=${branch#refs/heads/}

  bare=$ws_tmp/r$n
  # What the clone excludes is data, not configuration: kept, so it stays on the VM too.
  {
    timeout "$ws_quick" git init --quiet --bare "$bare" &&
      printf '%s\n' "$ws_common/objects" >"$bare/objects/info/alternates" &&
      { [ ! -f "$ws_common/info/exclude" ] || timeout 10 cp -- "$ws_common/info/exclude" "$bare/info/exclude"; }
  } 2>"$ws_tmp/err" </dev/null || { ws_failed "$n" "$(ws_why 'could not prepare the snapshot')"; continue; }
  export GIT_INDEX_FILE=$bare/snap-index

  # Submodules apart: `add` runs git inside each, with the configuration a session wrote there. `update-index` only
  # reads which commit its HEAD names.
  if ! {
    of_snap read-tree "$head" &&
      of_snap ls-files -z --stage >"$ws_tmp/stage" &&
      sed -z -n "s/^160000 [^$ws_tab]*$ws_tab//p" "$ws_tmp/stage" >"$ws_tmp/subs" &&
      { printf '.\0' && sed -z 's/^/:(top,exclude,literal)/' "$ws_tmp/subs"; } >"$ws_tmp/paths" &&
      of_snap add --update --pathspec-from-file="$ws_tmp/paths" --pathspec-file-nul &&
      in_snap update-index -z --remove --stdin <"$ws_tmp/subs"
  }; then
    ws_failed "$n" "$(ws_why 'could not read the worktree')"; unset GIT_INDEX_FILE; continue
  fi
  # New files git does not ignore, under the size limit; symbolic links are kept as links.
  of_snap ls-files -z --others --exclude-standard >"$ws_tmp/new" ||
    { ws_failed "$n" "$(ws_why 'could not list new files')"; unset GIT_INDEX_FILE; continue; }
  : >"$ws_tmp/keep"
  left=0
  if [ -s "$ws_tmp/new" ]; then
    (cd "$wt" && sed -z 's#^#./#' "$ws_tmp/new" |
      xargs -0 -r sh -c 'k=$1; shift; find "$@" -maxdepth 0 \( -type l -o \( -type f -size -"$k"k \) \) -print0' sh "$((max_kb + 1))") >"$ws_tmp/keep" 2>/dev/null || :
    total=$(tr -cd '\0' <"$ws_tmp/new" | wc -c)
    kept=$(tr -cd '\0' <"$ws_tmp/keep" | wc -c)
    left=$((total - kept))
  fi
  if [ -s "$ws_tmp/keep" ] && ! of_snap --literal-pathspecs add --pathspec-from-file="$ws_tmp/keep" --pathspec-file-nul; then
    ws_failed "$n" "$(ws_why 'could not add new files')"; unset GIT_INDEX_FILE; continue
  fi
  tree=$(of_snap write-tree) || { ws_failed "$n" "$(ws_why 'could not write the tree')"; unset GIT_INDEX_FILE; continue; }
  # The base: the oldest commit of HEAD's first-parent line that no remote branch holds, then its parent.
  of_wt rev-list --first-parent "$head" --not --remotes=origin >"$ws_tmp/line" ||
    { ws_failed "$n" "$(ws_why 'could not find the base')"; unset GIT_INDEX_FILE; continue; }
  first=$(tail -n 1 "$ws_tmp/line")
  base=$head was=
  if [ -n "$first" ]; then
    base=$(of_wt rev-parse --verify --quiet "$first^") || rc=$?
    case $rc in 0) ;; 1) rc=0 base= ;; esac
  fi
  if [ "$rc" = 0 ] && [ -n "$base" ]; then was=$(of_snap rev-parse "$base^{tree}") || rc=$?; fi
  if [ "$rc" != 0 ]; then ws_failed "$n" "$(ws_why 'could not read the base')"; unset GIT_INDEX_FILE; continue; fi
  if [ "$tree" = "$was" ]; then
    unset GIT_INDEX_FILE
    ws_ok "$n" "$base" "$head" "$branch" "$left" "$base"; continue
  fi
  # What changed or was added, as the tree has it; what was deleted, as empty files. No blob of the base is read.
  from=4b825dc642cb6eb9a060e54bf8d69288fbee4904 # the empty tree
  [ -z "$base" ] || from=$base^{tree}
  of_snap diff-tree -r -z --no-renames --name-only --diff-filter=AMT "$from" "$tree" >"$ws_tmp/changed" &&
    of_snap diff-tree -r -z --no-renames --name-only --diff-filter=D "$from" "$tree" >"$ws_tmp/deleted" &&
    empty=$(of_snap hash-object -w --stdin) &&
    sed -z "s#^#100644 $empty\t#" "$ws_tmp/deleted" >"$ws_tmp/gone" &&
    of_snap read-tree --empty &&
    in_snap update-index -z --index-info <"$ws_tmp/gone" &&
    gone=$(of_snap write-tree) &&
    of_snap read-tree --empty &&
    { [ ! -s "$ws_tmp/changed" ] || of_snap --literal-pathspecs reset --quiet "$tree" --pathspec-from-file="$ws_tmp/changed" --pathspec-file-nul; } &&
    kept=$(of_snap write-tree) ||
    { ws_failed "$n" "$(ws_why 'could not write what changed')"; unset GIT_INDEX_FILE; continue; }
  unset GIT_INDEX_FILE
  # Dated as HEAD: the same changes are the same snapshot, which a push does not send again.
  GIT_AUTHOR_DATE=$(of_snap show -s --format=%cI "$head") ||
    { ws_failed "$n" "$(ws_why 'could not read the date of HEAD')"; continue; }
  export GIT_AUTHOR_DATE GIT_COMMITTER_DATE=$GIT_AUTHOR_DATE
  snap=$(printf 'Thread %s: what its worktree deleted after a turn\n' "$thread" | in_snap commit-tree "$gone") &&
    snap=$(printf 'Thread %s: what its worktree changed or added after a turn\n\nBase: %s\nHead: %s\n' "$thread" "${base:--}" "$head" |
      in_snap commit-tree "$kept" -p "$snap") || {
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
