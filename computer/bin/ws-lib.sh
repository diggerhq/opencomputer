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
ws_tmp=$(mktemp -d "${TMPDIR:-/tmp}/ws.XXXXXX")
# Set while ws_in has a command in the background; ws_before is `$!` from before it started.
ws_running=
ws_before=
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
ws_q() {
  ws_dir=$1
  shift
  (cd "$ws_dir" && exec "$@") 2>"$ws_tmp/err" </dev/null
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
ws_ok() {
  ws_line=$1
  shift
  for ws_f in ok "$@"; do ws_line=$ws_line$ws_tab$ws_f; done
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
# locks, and what the clone's files say is only ever read as data.
#
# It has a remote, `origin`, only with <url>, which the host gives from the
# definition: never the clone's word for it. A partial clone stays partial.
# Sets ws_common, the clone's git directory. When it fails (ws_why), git has
# no repository at all, rather than the clone's.
ws_view() {
  export GIT_DIR="$ws_tmp/none" GIT_WORK_TREE="$1"
  ws_common=
  ws_g=$1/.git
  ws_c=
  if [ -f "$ws_g" ] && [ ! -L "$ws_g" ]; then
    ws_g=$(sed -n '1s/^gitdir: //p' "$ws_g")
    case $ws_g in /*) ;; *) ws_g=$1/$ws_g ;; esac
    if [ -f "$ws_g/commondir" ]; then ws_c=$(head -n 1 "$ws_g/commondir"); fi
  fi
  case $ws_c in /*) ;; *) ws_c=$ws_g/$ws_c ;; esac
  if [ -L "$1/.git" ] || [ ! -f "$ws_g/HEAD" ] || ! ws_c=$(cd "$ws_c" 2>/dev/null && pwd -P); then
    echo "fatal: no git directory at $1" >"$ws_tmp/err"
    return 1
  fi
  ws_v=$(mktemp -d "$ws_tmp/view.XXXXXX") || return 1
  cp -- "$ws_g/HEAD" "$ws_v/HEAD" 2>"$ws_tmp/err" || return 1
  for ws_f in objects refs packed-refs shallow; do ln -s "$ws_c/$ws_f" "$ws_v/$ws_f"; done
  for ws_f in logs info worktrees; do [ ! -d "$ws_c/$ws_f" ] || ln -s "$ws_c/$ws_f" "$ws_v/$ws_f"; done
  ln -s "$ws_g/index" "$ws_v/index"
  [ ! -f "$ws_g/MERGE_HEAD" ] || ln -s "$ws_g/MERGE_HEAD" "$ws_v/MERGE_HEAD"
  # No garbage collection from here: it outlives the command that starts it, and this directory does not.
  printf '[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tlogAllRefUpdates = true\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n' >"$ws_v/config"
  if [ -n "${2:-}" ]; then
    git config --file "$ws_v/config" remote.origin.url "$2"
    git config --file "$ws_v/config" remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
    if [ "$(git config --file "$ws_c/config" --type=bool --get remote.origin.promisor 2>/dev/null)" = true ]; then
      printf '[remote "origin"]\n\tpromisor = true\n\tpartialclonefilter = blob:none\n[extensions]\n\tpartialClone = origin\n' >>"$ws_v/config"
    fi
  fi
  ws_common=$ws_c
  GIT_DIR=$ws_v
}

# ws_keep <clone>: a clone whose worktrees are registered elsewhere (a thread's
# container sees its own registry over .git/worktrees; work 103) must never
# drop what only they reach, and has the directory the registries mount over.
# Written only when it differs: a session's git may hold the configuration's lock.
ws_keep() {
  for ws_k in gc.pruneExpire gc.worktreePruneExpire; do
    [ "$(git config --file "$1/.git/config" --get "$ws_k" 2>/dev/null)" = never ] ||
      git config --file "$1/.git/config" "$ws_k" never 2>/dev/null || :
  done
  mkdir -p -- "$1/.git/worktrees" 2>/dev/null || :
}

# ws_base <clone>: sets ws_b to the branch the clone's forks start from:
# origin/HEAD, asked of the remote once when the clone does not know it.
ws_base() {
  ws_b=$(ws_q "$1" git symbolic-ref --short refs/remotes/origin/HEAD) || {
    ws_in "$1" git remote set-head origin --auto >/dev/null || return 1
    ws_b=$(ws_q "$1" git symbolic-ref --short refs/remotes/origin/HEAD) || return 1
  }
  ws_b=${ws_b#origin/}
}
