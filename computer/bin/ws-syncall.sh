#!/bin/sh
# ws-syncall.sh fetch|forward|refresh <clones> <seconds>
#
# ws-sync.sh for many clones of one person in one run (syncAll in
# src/workspaces/housekeep.ts). On a `podman` host every run is a helper
# container, and every container the host creates or removes waits on Podman's
# one storage lock, sessions' starts included: one run per person and pass,
# not one per repository and step.
#
# stdin: one line per clone, `<repo><TAB><url><TAB><base>`: the remote, from
# the definition (ws_view in ws-lib.sh), and an empty base is origin/HEAD.
# Each repository's fetch or fast-forward is bounded by <seconds>, the question
# for its base by 20 s and every other git by less, so one that hangs does not cost the others their turn.
#
#   fetch    find the base, fetch --prune (after ws_keep), and say whether the
#            checkout needs a fast-forward:
#            `<repo> ok <base> <fetched|failed|timeout> <fetch ms> <current|behind|kept> <origin/base, short> <why>`
#            `behind`: the checkout is on <base> and not at origin/<base>; the
#            host fast-forwards it with `forward`, under its worktree lock.
#            `kept`: it is on another branch, or git could not say. <why> says
#            which, and holds a failed fetch's message. Reads only, apart from the fetch.
#            `<repo> failed <message>` when the base is not known.
#            Any mode: `<repo> failed no clone at <repo>` for one that is not there, and
#            `<repo> failed <message>` for one whose own origin is another repository (ws_view).
#   forward  ws-sync.sh --only=forward for each: its line.
#   refresh  a person is about to start a thread (src/workspaces/refresh.ts):
#            fetch <base> of every clone at the same time, only that branch and
#            no prune, as ws-add.sh would have. One that fails is tried once
#            more (another fetch may have held the ref's lock), within the same
#            <seconds>: `<repo> ok <base> <fetched|failed|timeout> <fetch ms> <why>`.
#            Lines in the order of the input.
set -eu
bin=$(cd "$(dirname "$0")" && pwd)
. "$bin/ws-lib.sh"
usage() { echo "usage: ws-syncall.sh fetch|forward|refresh <clones> <seconds> < <repo>TAB<url>TAB<base> lines" >&2; exit 2; }
[ $# -eq 3 ] || usage
mode=$1 clones=$2 secs=$3
ws_max=$secs ws_quick=10
# The remote's default branch is one short question, and a clone that has the answer keeps it.
[ "$ws_max" -le 20 ] || ws_max=20
case $mode in fetch | forward | refresh) ;; *) usage ;; esac
# Milliseconds of a clock that only goes forward: the wall clock may be stepped during a fetch.
ms() {
  read -r up _ </proc/uptime
  echo "${up%.*}${up#*.}0"
}

# refresh_one <repo> <url> <base>: its line.
refresh_one() {
  repo=$1 url=$2 b=$3 clone=$clones/$1
  [ -d "$clone/.git" ] && [ ! -L "$clone/.git" ] || { ws_failed "$repo" "no clone at $repo"; return 0; }
  ws_clone "$clone" "$url" || { ws_failed "$repo" "$(ws_why "no clone at $repo")"; return 0; }
  [ -z "$ws_foreign" ] || { ws_failed "$repo" "$ws_foreign"; return 0; }
  if [ -z "$b" ]; then
    ws_base "$clone" || { ws_failed "$repo" "$(ws_why 'no default branch')"; return 0; }
    b=$ws_b
  fi
  t0=$(ms)
  fetch=fetched why= rc=0
  ws_in "$clone" timeout --kill-after=5 "$secs" git fetch --quiet --no-prune --no-tags --no-recurse-submodules --end-of-options origin "refs/heads/$b" >/dev/null || rc=$?
  left=$((secs - ($(ms) - t0) / 1000))
  if [ "$rc" != 0 ] && [ "$rc" != 124 ] && [ "$rc" != 137 ] && [ "$left" -gt 0 ]; then
    rc=0
    ws_in "$clone" timeout --kill-after=5 "$left" git fetch --quiet --no-prune --no-tags --no-recurse-submodules --end-of-options origin "refs/heads/$b" >/dev/null || rc=$?
  fi
  case $rc in
    0) ;;
    124 | 137) fetch=timeout why='timed out' ;;
    *) fetch=failed why=$(ws_why "Command failed: git fetch --quiet --no-tags origin $b") ;;
  esac
  ws_ok "$repo" "$b" "$fetch" "$(($(ms) - t0))" "$why"
}

# Sets state (current, behind, kept), short (origin/<b>) and, when kept, why in kept.
# What git cannot answer is kept, and nothing more is asked: a git that gives no answer would be waited for each time.
look() {
  state=kept short= kept= rc=0
  cur=$(ws_branch "$clone") || rc=$?
  [ "$rc" -le 1 ] || { kept=$(ws_why 'Command failed: git symbolic-ref HEAD'); return 0; }
  remote=$(ws_q "$clone" git rev-parse --verify "refs/remotes/origin/$b") || { kept=$(ws_why "Command failed: git rev-parse origin/$b"); return 0; }
  short=$(ws_q "$clone" git rev-parse --short "$remote") || { kept=$(ws_why "Command failed: git rev-parse --short origin/$b"); return 0; }
  if [ "$cur" != "$b" ]; then
    kept="checkout is on ${cur:-a detached HEAD}, not $b; not fast-forwarded"
    return 0
  fi
  head=$(ws_q "$clone" git rev-parse --verify HEAD) || { kept=$(ws_why 'Command failed: git rev-parse HEAD'); return 0; }
  if [ "$head" = "$remote" ]; then state=current; else state=behind; fi
}

if [ "$mode" = refresh ]; then
  # Each repository in its own subshell, as in ws-add.sh; a stopped script stops them all.
  jobs=
  ws_cleanup() {
    [ -n "$jobs" ] || return 0
    # shellcheck disable=SC2086
    kill $jobs 2>/dev/null || :
    wait
  }
  n=0
  while IFS="$ws_tab" read -r repo url b || [ -n "${repo:-}" ]; do
    [ -n "$repo" ] || continue
    n=$((n + 1))
    (
      ws_tmp=$ws_tmp/$n
      mkdir "$ws_tmp"
      ws_cleanup() { :; }
      trap ws_stop TERM INT HUP
      refresh_one "$repo" "$url" "$b"
    ) >"$ws_tmp/out.$n" </dev/null &
    jobs="$jobs $!"
  done
  i=0
  for j in $jobs; do
    i=$((i + 1))
    wait "$j" || :
    cat "$ws_tmp/out.$i"
  done
  jobs=
  exit 0
fi

while IFS="$ws_tab" read -r repo url b || [ -n "${repo:-}" ]; do
  [ -n "$repo" ] || continue
  clone=$clones/$repo
  rc=0
  # ws_keep makes .git/worktrees: never in what is not a clone.
  [ -d "$clone/.git" ] && [ ! -L "$clone/.git" ] || { ws_failed "$repo" "no clone at $repo"; continue; }
  if [ "$mode" = forward ]; then
    ws_in "$clones" timeout --kill-after=5 "$secs" sh "$bin/ws-sync.sh" --only=forward "$clones" "$repo" "$b" "$url" || rc=$?
    case $rc in
      0) ;;
      124 | 137) ws_failed "$repo" 'fast-forward: timed out' ;;
      *) ws_failed "$repo" "fast-forward: $(ws_why "exit $rc")" ;;
    esac
    continue
  fi

  ws_clone "$clone" "$url" || { ws_failed "$repo" "$(ws_why "no clone at $repo")"; continue; }
  [ -z "$ws_foreign" ] || { ws_failed "$repo" "$ws_foreign"; continue; }
  if [ -z "$b" ]; then
    ws_base "$clone" || { ws_failed "$repo" "$(ws_why 'no default branch')"; continue; }
    b=$ws_b
  fi
  ws_keep "$clone"
  fetch=fetched why=
  t0=$(ms)
  ws_in "$clone" timeout --kill-after=5 "$secs" git fetch --quiet $ws_prune --no-recurse-submodules origin >/dev/null || rc=$?
  took=$(($(ms) - t0))
  case $rc in
    0) ;;
    124 | 137) fetch=timeout why='fetch: timed out' ;;
    *) fetch=failed why="fetch: $(ws_why 'Command failed: git fetch --quiet --prune origin')" ;;
  esac
  look
  ws_ok "$repo" "$b" "$fetch" "$took" "$state" "$short" "${why:+$why${kept:+; }}$kept"
done
