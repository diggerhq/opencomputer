#!/bin/sh
# ws-history.sh push|pull <home>
#
# Work 183: a thread's conversation off the VM, so a prune that deletes its
# home does not lose it. The harnesses' transcripts, Claude's
# <home>/.claude/projects and each Codex home's sessions
# (<home>/.calvin/codex/<hash>/sessions, codex-home.ts), go as one gzipped tar
# (paths from <home>) to the thread's object in the organization's Tigris
# bucket, and come back from it into a home that has none. Nothing else of a
# Codex home leaves: its config is written again at start, and it has no auth.
# An archive from before Codex was included holds projects/ alone (from
# <home>/.claude), and still comes back.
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
tgz=$ws_tmp/history.tgz

# The transcript directories of this home that hold something, relative to it.
transcripts() {
  for d in "$home"/.claude/projects "$home"/.calvin/codex/*/sessions; do
    [ -d "$d" ] && [ ! -L "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ] && printf '%s\n' "${d#"$home"/}"
  done
  return 0
}

case $op in
push)
  list=$(transcripts)
  [ -n "$list" ] || { printf 'history\tnone\n'; exit 0; }
  # The names are .claude/projects and .calvin/codex/<hex>/sessions: no spaces, safe unquoted.
  # shellcheck disable=SC2086
  ws_in "$home" tar -czf "$tgz" $list || { ws_failed history "tar: $(ws_why 'failed')"; exit 0; }
  ws_in "$ws_tmp" curl -fsS --retry 2 --max-time 300 -H 'Content-Type: application/gzip' --upload-file "$tgz" "$url" -o /dev/null ||
    { ws_failed history "upload: $(ws_why 'failed')"; exit 0; }
  ws_ok history "$(wc -c <"$tgz" | tr -d ' ')"
  ;;
pull)
  [ -n "$(transcripts)" ] && { printf 'history\tkept\n'; exit 0; }
  code=$(curl -sS --retry 2 --max-time 300 -o "$tgz" -w '%{http_code}' "$url" 2>"$ws_tmp/err") || code=
  case $code in
  200) ;;
  404) printf 'history\tnone\n'; exit 0 ;;
  *) ws_failed history "download: ${code:+HTTP $code }$(ws_why 'failed')"; exit 0 ;;
  esac
  ws_in "$ws_tmp" tar -tzf "$tgz" >"$ws_tmp/names" && ws_in "$ws_tmp" tar -tzvf "$tgz" >"$ws_tmp/long" ||
    { ws_failed history "tar: $(ws_why 'failed')"; exit 0; }
  # Only what push wrote: entries under the transcript directories (or projects/, from before Codex), no parent
  # paths, no links.
  if grep -Eq '^projects(/|$)' "$ws_tmp/names"; then
    into=$home/.claude allowed='^projects(/|$)'
  else
    into=$home allowed='^(\.claude/projects|\.calvin/codex/[0-9a-f]{24}/sessions)(/|$)'
  fi
  if grep -Ev "$allowed" "$ws_tmp/names" | grep -q . || grep -Eq '(^|/)\.\.(/|$)' "$ws_tmp/names" ||
    cut -c1 "$ws_tmp/long" | grep -Ev '^[-d]$' | grep -q .; then
    ws_failed history "the archive holds more than transcripts"; exit 0
  fi
  mkdir -p "$into"
  ws_in "$into" tar -xzf "$tgz" --no-same-owner --no-same-permissions || { ws_failed history "untar: $(ws_why 'failed')"; exit 0; }
  # A Codex home is its session's alone (codex/config.ts makes it 0700).
  for d in "$home"/.calvin/codex/*/; do [ -d "$d" ] && [ ! -L "${d%/}" ] && chmod 700 "$d"; done
  ws_ok history "$(wc -c <"$tgz" | tr -d ' ')"
  ;;
*) echo "ws-history.sh: push or pull" >&2; exit 2 ;;
esac
