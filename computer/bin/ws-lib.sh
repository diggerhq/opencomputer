# Shared by the ws-*.sh scripts (work 103, seam S2): sourced, never run.
#
# The scripts hold the git sequences of src/workspaces; TypeScript keeps the
# locks, the scheduling, the telemetry and the parsing (script-runner.ts).
# Paths are arguments, so a script does not know where it runs.
#
# Contract of every script:
# - one line per repository on stdout, tab-separated: the repository, `ok` or
#   `failed`, then what the script documents; a failed line's third field is a
#   one-line message. The exit status is non-zero only for a wrong call.
#   A field never holds a tab or a newline: a name that could (a directory a
#   session made) is answered by its position in the input (ws-inspect.sh).
# - running it twice gives the same result.
# - git never prompts, and a command that can take long (clone, fetch, a
#   checkout) ends with the script when the script is signalled.

export GIT_TERMINAL_PROMPT=0
ws_tab=$(printf '\t')
ws_breaks=$(printf '\t\r\n.')
ws_breaks=${ws_breaks%.}
ws_tmp=$(mktemp -d "${TMPDIR:-/tmp}/ws.XXXXXX")
# Set while ws_in has a command in the background; ws_before is `$!` from before it started.
ws_running=
ws_before=
# Seconds one ws_q may take, and ws_base's question to the remote; 0: no limit.
ws_quick=0
ws_max=0
# What a script leaves half done when it is stopped; scripts redefine it.
ws_cleanup() { :; }
trap 'rm -rf "$ws_tmp"' EXIT
ws_stop() {
  trap - TERM INT HUP
  # `$!` and not a variable set after the `&`: a signal that arrives while the
  # shell starts the command runs this before any next assignment. `$!` is the
  # command's as soon as it exists; until then it is still ws_before.
  if [ -n "$ws_running" ] && [ "${!:-}" != "$ws_before" ]; then
    ws_pid=$!
    # Again every second until it is gone: a command this young may still be
    # the shell's own copy, which drops a signal on its way to becoming it.
    (while kill "$ws_pid" 2>/dev/null; do sleep 1; done) </dev/null >/dev/null 2>&1 &
    wait "$ws_pid" 2>/dev/null || :
  fi
  ws_cleanup || :
  exit 143
}
trap ws_stop TERM INT HUP

# ws_in <dir> <command…>: run it there and wait in a way a signal interrupts
# (the shell does not run a trap while a foreground command runs). Its stderr
# is kept for ws_why; returns its status.
ws_in() {
  ws_dir=$1
  shift
  ws_before=${!:-}
  ws_running=1
  (cd "$ws_dir" && exec "$@") 2>"$ws_tmp/err" </dev/null &
  ws_rc=0
  wait "$!" || ws_rc=$?
  ws_running=
  return "$ws_rc"
}

# ws_q <dir> <command…>: a quick command there, in the foreground, for $(…).
# Bounded by ws_quick, which ws_view sets: a pipe a session leaves where git
# reads (a `.gitignore`, an object) never answers. Returns 124 when it ran out.
ws_q() {
  ws_dir=$1
  shift
  if [ "$ws_quick" = 0 ]; then
    (cd "$ws_dir" && exec "$@") 2>"$ws_tmp/err" </dev/null
    return
  fi
  ws_rc=0
  (cd "$ws_dir" && exec timeout --kill-after=5 "$ws_quick" "$@") 2>"$ws_tmp/err" </dev/null || ws_rc=$?
  case $ws_rc in 124 | 137)
    echo "fatal: git gave no answer in $ws_quick s" >"$ws_tmp/err"
    return 124
    ;;
  esac
  return "$ws_rc"
}

# ws_why <fallback>: why the last ws_in or ws_q failed, in one line: git's
# first `fatal:` or `error:` line, else the last line it wrote (errText in clones.ts).
ws_why() {
  ws_m=$(grep -E '^(fatal|error):' "$ws_tmp/err" 2>/dev/null | head -n 1) || :
  [ -n "$ws_m" ] || ws_m=$(grep -v '^$' "$ws_tmp/err" 2>/dev/null | tail -n 1) || :
  [ -n "$ws_m" ] || ws_m=$1
  printf '%s' "$ws_m" | tr '\t\r\n' '   '
}

# ws_ok <repo> <field…>, ws_failed <repo> <message>: the repository's line.
# A field may be a name a session wrote (a branch, in HEAD): never a second field or line.
ws_ok() {
  ws_line=$1
  shift
  for ws_f in ok "$@"; do
    case $ws_f in *["$ws_breaks"]*) ws_f=$(printf '%s' "$ws_f" | tr '\t\r\n' '   ') ;; esac
    ws_line=$ws_line$ws_tab$ws_f
  done
  printf '%s\n' "$ws_line"
}
ws_failed() {
  printf '%s\tfailed\t%s\n' "$1" "$(printf '%s' "$2" | tr '\t\r\n' '   ')"
}

# ws_view <dir> [<url>]: every git after it works on the repository checked out
# at <dir> (a clone, a worktree or a submodule) and reads no configuration and
# no hook of it. A session writes all of `.git`, and a helper's git can reach
# the token socket: whatever program that configuration names would run beside it.
#
# GIT_DIR becomes a directory of this script's own: links to the repository's
# objects, refs and index, a copy of HEAD, and a configuration written here
# (the layout of git's contrib/git-new-workdir). So no list of dangerous keys
# is kept, refs and objects are still written in the clone under git's own
# locks, and what the clone's files say is only ever read as data: a ref name,
# a branch or a path from there is given to git as a full ref or after `--`,
# never where it could be an option.
#
# It has a remote, `origin`, only with <url>, which the host gives from the
# definition: never the clone's word for it. A clone whose own origin is
# another repository is one a person set up (a fork): it gets no remote, and
# ws_foreign says why, for the scripts that would fetch or move it. A partial
# clone stays partial, a sparse checkout sparse, a clone of one branch fetches
# that one, and ws_prune is `--prune` only when the clone fetches origin's
# branches and nothing else, which a prune would drop; else `--no-prune`, since
# the image's own configuration prunes.
#
# A git directory with a link or a pipe where git reads refs or writes is
# refused: through a link git would change another clone, and a pipe never
# answers. Its configuration is read once, into a copy, in bounded time and
# without this script's input. One that borrows objects from another directory
# (alternates) is refused too: what is there was not looked at. So is one where
# a file of one short text (HEAD, a ref, the configuration) is over 1 MB, which
# git would read whole into memory.
#
# Known, and not held here:
# - What a session changes after that check, a link put in place of a file: a
#   write from here can then reach what it names (ws_keep, ws-forget.sh's `git
#   config`, git's own locks). So can the directory a worktree's `.git` file
#   names (ws_clone takes none). What the helper's container sees is the only
#   bound: all of the person's clones and the run directory with the token
#   socket, both writable (helperArgs in src/host/sandbox/podman-args.ts). For a
#   published bot, that is the clones of every speaker's threads.
# - How much memory git takes for an index, packed-refs, a file of patterns or
#   an object: a helper has no memory limit, only its time.
# - A helper that Podman ends at its time limit is killed, and git leaves its
#   lock (`index.lock`, `<ref>.lock`): that clone then says so until somebody
#   removes the file. A git that is asked to end (ws_q, ws_in) removes its own.
# Sets ws_common, the clone's git directory. When it fails (ws_why), git has
# no repository at all, rather than the clone's.
ws_view() {
  [ "$ws_quick" != 0 ] || ws_quick=30
  export GIT_DIR="$ws_tmp/none" GIT_WORK_TREE="$1"
  ws_common= ws_foreign= ws_prune=--no-prune
  ws_g=$1/.git
  ws_c=
  if [ -f "$ws_g" ] && [ ! -L "$ws_g" ]; then
    ws_g=$(ws_first "$ws_g") || { ws_unread "$1/.git"; return 1; }
    case $ws_g in 'gitdir: '?*) ws_g=${ws_g#gitdir: } ;; *) ws_g=$ws_tmp/none ;; esac
    case $ws_g in /*) ;; *) ws_g=$1/$ws_g ;; esac
    if [ -e "$ws_g/commondir" ] || [ -L "$ws_g/commondir" ]; then
      # Never "no git directory", whatever is wrong with it: there is one, and it may hold work.
      [ -f "$ws_g/commondir" ] && [ ! -L "$ws_g/commondir" ] && ws_c=$(ws_first "$ws_g/commondir") &&
        (case $ws_c in /*) ;; *) ws_c=$ws_g/$ws_c ;; esac && cd "$ws_c" 2>/dev/null) || { ws_unread "$ws_g/commondir"; return 1; }
    fi
  fi
  case $ws_c in /*) ;; *) ws_c=$ws_g/$ws_c ;; esac
  if [ -L "$1/.git" ] || { [ ! -e "$ws_g/HEAD" ] && [ ! -L "$ws_g/HEAD" ]; } || ! ws_c=$(cd "$ws_c" 2>/dev/null && pwd -P); then
    echo "fatal: no git directory at $1" >"$ws_tmp/err"
    return 1
  fi
  ws_m=$({
    ws_find "$ws_g/index" "$ws_g"/sharedindex.* "$ws_c/packed-refs" "$ws_c/shallow" -prune ! -type f -print
    ws_find "$ws_g/HEAD" "$ws_g/MERGE_HEAD" "$ws_g/config.worktree" "$ws_c/config" -prune \( ! -type f -o -size +2048 \) -print
    ws_find "$ws_c/info" "$ws_c/worktrees" -prune ! -type d -print
    # Git reads the HEAD, gitdir and state of every worktree to know which branches are in use.
    ws_find "$ws_c/worktrees" -mindepth 1 -maxdepth 3 \( ! -type d ! -type f ! -type s -o -type f -size +2048 \( -name HEAD -o -name gitdir -o -name commondir \) \) -print
    # Only read, so a link to a file is fine; one to nothing is as if absent.
    ws_find -L "$ws_c/info/exclude" "$ws_c/info/attributes" "$ws_c/info/sparse-checkout" "$ws_c/info/grafts" -prune ! -type d ! -type f ! -type l -print
    ws_find "$ws_c/objects" "$ws_c/logs" ! -type d ! -type f -print
    ws_find "$ws_c/refs" ! -type d \( ! -type f -o -size +2048 \) -print
  } 2>/dev/null </dev/null | head -n 1)
  if [ "$ws_m" = : ]; then
    echo "fatal: $ws_c could not be looked through in 20 s; clone left alone" >"$ws_tmp/err"
    return 1
  elif [ -f "$ws_m" ] && [ ! -L "$ws_m" ]; then
    echo "fatal: $ws_m is larger than 1 MB; clone left alone" >"$ws_tmp/err"
    return 1
  elif [ -n "$ws_m" ]; then
    echo "fatal: $ws_m is a link or no plain file; clone left alone" >"$ws_tmp/err"
    return 1
  fi
  if [ -s "$ws_c/objects/info/alternates" ]; then
    echo "fatal: $ws_c borrows objects from another directory (objects/info/alternates); clone left alone" >"$ws_tmp/err"
    return 1
  fi
  ws_v=$(mktemp -d "$ws_tmp/view.XXXXXX") || return 1
  timeout 10 cp -- "$ws_g/HEAD" "$ws_v/HEAD" 2>"$ws_tmp/err" </dev/null || return 1
  # The clone's own configuration, as data: `git config --file` follows no include and runs nothing.
  for ws_f in "$ws_c/config" "$ws_g/config.worktree"; do
    : >"$ws_v/its.${ws_f##*/}"
    [ ! -f "$ws_f" ] || timeout 10 cp -- "$ws_f" "$ws_v/its.${ws_f##*/}" 2>"$ws_tmp/err" </dev/null || return 1
  done
  for ws_f in objects refs packed-refs shallow; do ln -s "$ws_c/$ws_f" "$ws_v/$ws_f"; done
  for ws_f in logs info worktrees; do [ ! -d "$ws_c/$ws_f" ] || ln -s "$ws_c/$ws_f" "$ws_v/$ws_f"; done
  ln -s "$ws_g/index" "$ws_v/index"
  # A split index is read with its shared part; one written from here is whole (core.splitIndex below).
  for ws_f in "$ws_g"/sharedindex.*; do [ ! -f "$ws_f" ] || ln -s "$ws_f" "$ws_v/${ws_f##*/}"; done
  [ ! -f "$ws_g/MERGE_HEAD" ] || ln -s "$ws_g/MERGE_HEAD" "$ws_v/MERGE_HEAD"
  # No garbage collection from here: it outlives the command that starts it, and this directory does not.
  printf '[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tlogAllRefUpdates = true\n\tsplitIndex = false\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n' >"$ws_v/config"
  if [ "$ws_g" = "$1/.git" ]; then
    for ws_f in core.sparseCheckout core.sparseCheckoutCone; do
      for ws_k in config config.worktree; do
        ws_m=$(ws_config "its.$ws_k" --type=bool --get "$ws_f") || { [ $? = 1 ] || return 1; continue; }
        ws_config config "$ws_f" "$ws_m" || return 1
      done
    done
  fi
  ws_m=$(ws_config its.config --get-all remote.origin.url) || [ $? = 1 ] || return 1
  if [ -n "${2:-}" ] && [ "$(ws_same "$(printf '%s\n' "$ws_m" | head -n 1)")" != "$(ws_same "$2")" ]; then
    ws_foreign="origin is not the definition's remote; clone left alone. If it is the same repository, renamed: git remote set-url origin $2"
  elif [ -n "${2:-}" ]; then
    ws_config config remote.origin.url "$2" || return 1
    ws_m=$(ws_config its.config --get-all remote.origin.fetch) || [ $? = 1 ] || return 1
    ws_f=${ws_m#+refs/heads/}
    ws_f=${ws_f%%:*}
    if [ "$ws_m" = '+refs/heads/*:refs/remotes/origin/*' ]; then
      ws_prune=--prune
    elif [ "$ws_m" != "+refs/heads/$ws_f:refs/remotes/origin/$ws_f" ] || ! timeout 10 git check-ref-format "refs/heads/$ws_f" </dev/null; then
      ws_m='+refs/heads/*:refs/remotes/origin/*'
    fi
    ws_config config remote.origin.fetch "$ws_m" || return 1
    ws_m=$(ws_config its.config --type=bool --get remote.origin.promisor) || [ $? = 1 ] || return 1
    if [ "$ws_m" = true ]; then
      printf '[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n[extensions]\n\tpartialClone = origin\n' >>"$ws_v/config"
    fi
  fi
  ws_common=$ws_c
  GIT_DIR=$ws_v
}

# ws_find <find's arguments>: for ws_view, the paths found; `:` when it took too long.
ws_find() {
  ws_rc=0
  timeout 20 find "$@" || ws_rc=$?
  [ "$ws_rc" != 124 ] || echo :
}
# ws_first <file>: for ws_view, the first line of a file that holds one path, read no further than a path can be long.
ws_first() {
  ws_m=$(timeout 10 head -c 4096 -- "$1" 2>/dev/null </dev/null) || return 1
  printf '%s\n' "$ws_m" | head -n 1
}
# ws_config <config|its.config|its.config.worktree> <argument…>: for ws_view, `git config` on that file of the view. 1: it has no such key.
ws_config() {
  ws_file=$ws_v/$1 ws_rc=0
  shift
  timeout 10 git config --file "$ws_file" "$@" 2>"$ws_tmp/err" </dev/null || ws_rc=$?
  case $ws_rc in 0 | 1) return "$ws_rc" ;; esac
  [ -s "$ws_tmp/err" ] || ws_unread "the configuration in $ws_c"
  return 2
}
ws_unread() { echo "fatal: $1 could not be read; clone left alone" >"$ws_tmp/err"; }

# ws_clone <clone> [<url>]: ws_view of a clone, whose `.git` is a directory. A
# file there names another one, which can name a third (`commondir`): git would
# then change that clone, with no link to see.
ws_clone() {
  if [ -L "$1" ] || [ -L "$1/.git" ] || [ ! -d "$1/.git" ]; then
    export GIT_DIR="$ws_tmp/none"
    echo "fatal: no git directory at $1" >"$ws_tmp/err"
    return 1
  fi
  ws_view "$@"
}

# ws_same <url>: the remote in one spelling, to compare two. Only to compare:
# what is fetched is the definition's.
ws_same() {
  printf '%s\n' "$1" | tr '[:upper:]' '[:lower:]' |
    sed -E -e 's#^((https?|git|ssh)://)?([^/@]*@)?(www\.)?github\.com[:/]/*#https://github.com/#' -e 's#/+$##' -e 's#\.git$##'
}

# ws_github <url>: `owner/repo` when it is a repository on GitHub, else nothing.
# It ends up in a credential helper's command line, which git gives a shell.
ws_github() {
  case $1 in *["$ws_breaks"]*) return 0 ;; esac
  printf '%s\n' "$1" | sed -n -e 's#/*$##' -e 's#\.git$##' -e 's#^https://github\.com/\([A-Za-z0-9-]\{1,\}/[A-Za-z0-9_.-]\{1,\}\)$#\1#p'
}

# ws_branch <dir>: the branch checked out there; fails when detached. Not
# `--short`, which says `heads/x` when a tag is called x.
ws_branch() {
  ws_m=$(ws_q "$1" git symbolic-ref --quiet HEAD) || return $?
  printf '%s' "${ws_m#refs/heads/}"
}

# ws_gone <dir> <ref>: true when git says there is no such ref. False for one that is
# damaged, for which `rev-parse --verify --quiet` answers as for none: ws_why says what is wrong.
ws_gone() {
  if ws_q "$1" git show-ref --exists "$2" >/dev/null; then
    echo "fatal: $2 is there and names no commit" >"$ws_tmp/err"
    return 1
  else
    ws_rc=$?
  fi
  # Git 2.43 calls the empty directory a deleted `<ref>/x` leaves an error.
  [ "$ws_rc" = 2 ] || { [ "$ws_rc" = 1 ] && [ -d "$ws_common/$2" ]; }
}

# ws_keep <clone>: a clone whose worktrees are registered elsewhere (a thread's
# container sees its own registry over .git/worktrees; work 103) must never
# drop what only they reach, and has the directory the registries mount over.
# Written only when it differs: a session's git may hold the configuration's lock.
# GIT_DIR names no repository: git 2.56 opens the one it names even for --file.
ws_keep() {
  for ws_k in gc.pruneExpire gc.worktreePruneExpire; do
    [ "$(GIT_DIR=$ws_tmp/none timeout 10 git config --file "$1/.git/config" --get "$ws_k" 2>/dev/null </dev/null)" = never ] ||
      GIT_DIR=$ws_tmp/none timeout 10 git config --file "$1/.git/config" "$ws_k" never 2>/dev/null </dev/null || :
  done
  mkdir -p -- "$1/.git/worktrees" 2>/dev/null || :
}

# ws_base <clone>: sets ws_b to the branch the clone's forks start from:
# origin/HEAD, asked of the remote once when the clone does not know it. A
# session can write that file: what is no branch of origin, or reads as an
# option, counts as not known.
ws_base() {
  ws_origin_head "$1" || {
    [ $? != 124 ] || return 1 # no answer: not asked again
    ws_in "$1" timeout --kill-after=5 "$ws_max" git remote set-head origin --auto >/dev/null || return 1
    ws_origin_head "$1" || return 1
  }
}
ws_origin_head() {
  ws_b=$(ws_q "$1" git symbolic-ref refs/remotes/origin/HEAD) || return $?
  case $ws_b in
    refs/remotes/origin/-* | *["$ws_breaks"]*) ;;
    refs/remotes/origin/?*)
      ws_b=${ws_b#refs/remotes/origin/}
      ! timeout 10 git check-ref-format "refs/heads/$ws_b" </dev/null || return 0
      ;;
  esac
  echo "fatal: origin/HEAD is not a branch of origin" >"$ws_tmp/err"
  return 1
}
