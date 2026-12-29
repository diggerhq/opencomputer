#!/bin/sh
# ws-restore-fetch.sh <workspace> <thread> <repo>=<snapshot sha>=<url>…
#
# Work 183: the first half of bringing back a thread whose workspace was
# pruned. For each repository, fetch `refs/threads/<thread>` from the
# organization's private mirror of <url>, its remote in the definition, on
# Code.Storage (where ws-snapshot.sh pushed it after the thread's last turn)
# into a throwaway bare repository, <workspace>/.oc-restore/<repo>.git, whose
# objects are borrowed from the clone (alternates), and check that it is
# <snapshot sha>. ws-restore.sh, in the thread's container and without this
# credential, then fetches from it into the worktree and removes it.
#
# This script holds the mirror's credential, so nothing a session can configure
# runs here: the clone is read only for its objects, and the fetch runs in a
# bare repository only this script can write, with no system or global
# configuration; it is put in the workspace, which a session writes, once git
# is done with it.
#
# Prints `<repo> ok` or `<repo> failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -ge 3 ] || { echo "usage: ws-restore-fetch.sh <workspace> <thread> <repo>=<sha>=<url>…" >&2; exit 2; }
workspace=$1 thread=$2
shift 2
case $thread in *[!A-Za-z0-9._-]* | '' | .*) echo "ws-restore-fetch.sh: bad thread key" >&2; exit 2 ;; esac
helper=$(dirname "$0")/git-credential-slack-presence
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
clones=${WS_CLONES:-/clones}
# A session writes the workspace: never through a link it left there.
[ ! -L "$workspace/.oc-restore" ] || rm -f -- "$workspace/.oc-restore"
mkdir -p "$workspace/.oc-restore"

for arg in "$@"; do
  repo=${arg%%=*} sha=${arg#*=}
  url=${sha#*=} sha=${sha%%=*}
  case $repo in *[!A-Za-z0-9._-]* | '' | .*) ws_failed "?" "bad repository name"; continue ;; esac
  case $sha in *[!0-9a-f]* | '') ws_failed "$repo" "bad snapshot"; continue ;; esac
  clone=$clones/$repo/.git
  full=$(ws_github "$url")
  [ -n "$full" ] || { ws_failed "$repo" "the definition has no GitHub repository of that name"; continue; }
  dest=$workspace/.oc-restore/$repo.git bare=$ws_tmp/$repo.git
  rm -rf -- "$dest" "$bare"
  git init --quiet --bare "$bare"
  printf '%s\n' "$clone/objects" >"$bare/objects/info/alternates"
  remote=$(SP_TOKEN_SOCKET=${SP_TOKEN_SOCKET:-} "$helper" thread-mirror-remote "$full") || remote=
  case $remote in https://*.code.storage/threads-*.git) ;; *) ws_failed "$repo" "no thread mirror for $full"; continue ;; esac
  if ! ws_in "$bare" git -c credential.helper= -c "credential.helper=$helper thread-mirror $full" -c credential.useHttpPath=true \
    fetch --quiet --no-tags "$remote" "+refs/threads/$thread:refs/threads/$thread"; then
    ws_failed "$repo" "$(ws_why "Command failed: git fetch from the thread mirror of $full")"; continue
  fi
  got=$(git --git-dir="$bare" rev-parse --verify --quiet "refs/threads/$thread") || got=
  if [ "$got" != "$sha" ]; then
    ws_failed "$repo" "the mirror has ${got:-nothing} for this thread, not the snapshot recorded ($sha)"; continue
  fi
  cp -R -- "$bare" "$dest" 2>"$ws_tmp/err" || { rm -rf -- "$dest"; ws_failed "$repo" "$(ws_why 'could not put the snapshot in the workspace')"; continue; }
  ws_ok "$repo"
done
