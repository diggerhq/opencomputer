#!/bin/sh
# ws-history.sh push|pull <home>
#
# Work 183: a thread's conversation off the VM, so a prune that deletes its
# home does not lose it. The harness's transcripts, <home>/.claude/projects,
# go as one gzipped tar to the thread's object in the organization's Tigris
# bucket, and come back from it into a home that has none.
#
# The object's presigned URL comes on stdin, one line, never in argv (argv is
# visible to every process). No key to the bucket is ever on the computer:
# the gateway signs one object's URL for an hour.
#
# push: the home is read-only. Prints `history ok <bytes>`, `history none`
#   (no transcript yet: nothing to save) or `history failed <message>`.
# pull: prints `history ok <bytes>`, `history kept` (the home has
#   transcripts: left as they are), `history none` (no object) or
#   `history failed <message>`.
set -eu
. "$(dirname "$0")/ws-lib.sh"
[ $# -eq 2 ] || { echo "usage: ws-history.sh push|pull <home>" >&2; exit 2; }
op=$1 home=$2
IFS= read -r url || url=
case $url in https://*) ;; *) ws_failed history "no URL"; exit 0 ;; esac
dir=$home/.claude/projects
tgz=$ws_tmp/history.tgz

case $op in
push)
  [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] || { printf 'history\tnone\n'; exit 0; }
  ws_in "$home/.claude" tar -czf "$tgz" projects || { ws_failed history "tar: $(ws_why 'failed')"; exit 0; }
  ws_in "$ws_tmp" curl -fsS --retry 2 --max-time 300 -H 'Content-Type: application/gzip' --upload-file "$tgz" "$url" -o /dev/null ||
    { ws_failed history "upload: $(ws_why 'failed')"; exit 0; }
  ws_ok history "$(wc -c <"$tgz" | tr -d ' ')"
  ;;
pull)
  [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] && { printf 'history\tkept\n'; exit 0; }
  code=$(curl -sS --retry 2 --max-time 300 -o "$tgz" -w '%{http_code}' "$url" 2>"$ws_tmp/err") || code=
  case $code in
  200) ;;
  404) printf 'history\tnone\n'; exit 0 ;;
  *) ws_failed history "download: ${code:+HTTP $code }$(ws_why 'failed')"; exit 0 ;;
  esac
  mkdir -p "$home/.claude"
  # Only what push wrote: entries under projects/, no absolute or parent paths, no links.
  ws_in "$ws_tmp" tar -tzf "$tgz" >"$ws_tmp/names" && ws_in "$ws_tmp" tar -tzvf "$tgz" >"$ws_tmp/long" ||
    { ws_failed history "tar: $(ws_why 'failed')"; exit 0; }
  if grep -Ev '^projects(/|$)' "$ws_tmp/names" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$ws_tmp/names" ||
    cut -c1 "$ws_tmp/long" | grep -Ev '^[-d]$' | grep -q .; then
    ws_failed history "the archive holds more than transcripts"; exit 0
  fi
  ws_in "$home/.claude" tar -xzf "$tgz" --no-same-owner --no-same-permissions || { ws_failed history "untar: $(ws_why 'failed')"; exit 0; }
  ws_ok history "$(wc -c <"$tgz" | tr -d ' ')"
  ;;
*) echo "ws-history.sh: push or pull" >&2; exit 2 ;;
esac
