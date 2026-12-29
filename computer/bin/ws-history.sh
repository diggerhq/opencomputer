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
#   More lines on stdin make one more object, this turn's: line 2 its URL
#   (empty: none), line 3 the turn's index (one line of JSON, the host's), then
#   the manifest of the last push, `<size> <sha256> <path>` a line (paths from
#   <home>). The turn's archive holds turn.json (the index) and, of each
#   transcript, only what changed since: `<path>.append` with the bytes added
#   when its first <size> bytes still hash to <sha256>, else `<path>` whole;
#   unchanged ones are left out. Also prints `turn ok <bytes> <manifest>`, the
#   new manifest in base64 on one line, or `turn failed <message>`; the
#   latest-copy object above does not depend on it.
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
nl='
'
turn_url= index=
if [ "$op" = push ]; then
  IFS= read -r turn_url || turn_url=
  IFS= read -r index || index=
  cat >"$ws_tmp/old" || :
fi

# This turn's archive and the new manifest (see above); prints the `turn` line.
push_turn() {
  case $turn_url in https://*) ;; *) ws_failed turn "no URL"; return 0 ;; esac
  t=$ws_tmp/turn
  mkdir -p "$t"
  printf '%s\n' "$index" >"$t/turn.json"
  : >"$ws_tmp/new"
  # shellcheck disable=SC2086
  for d in $list; do
    # Not a path with a line break: it is two lines here, the second a path of its own.
    (cd "$home" && LC_ALL=C find "$d" -type f ! -path "*$nl*") || return 0
  done >"$ws_tmp/files"
  while IFS= read -r f; do
    case $f in *[[:space:]]*) continue ;; .claude/projects/* | .calvin/codex/*) ;; *) continue ;; esac
    [ -f "$home/$f" ] || continue
    size=$(wc -c <"$home/$f" | tr -d ' ')
    sum=$(head -c "$size" "$home/$f" | sha256sum | cut -d' ' -f1)
    printf '%s %s %s\n' "$size" "$sum" "$f" >>"$ws_tmp/new"
    old=$(awk -v p="$f" '$3 == p { print $1, $2; exit }' "$ws_tmp/old")
    osize=${old%% *} osum=${old#* }
    [ -n "$old" ] && [ "$osize" = "$size" ] && [ "$osum" = "$sum" ] && continue
    mkdir -p "$t/$(dirname "$f")"
    if [ -n "$old" ] && [ "$osize" -lt "$size" ] && [ "$(head -c "$osize" "$home/$f" | sha256sum | cut -d' ' -f1)" = "$osum" ]; then
      tail -c +"$((osize + 1))" "$home/$f" | head -c "$((size - osize))" >"$t/$f.append"
    else
      head -c "$size" "$home/$f" >"$t/$f"
    fi
  done <"$ws_tmp/files"
  ws_in "$t" tar -czf "$ws_tmp/turn.tgz" . || { ws_failed turn "tar: $(ws_why 'failed')"; return 0; }
  ws_in "$ws_tmp" curl -fsS --retry 2 --max-time 300 -H 'Content-Type: application/gzip' --upload-file "$ws_tmp/turn.tgz" "$turn_url" -o /dev/null ||
    { ws_failed turn "upload: $(ws_why 'failed')"; return 0; }
  ws_ok turn "$(wc -c <"$ws_tmp/turn.tgz" | tr -d ' ')" "$(base64 -w0 <"$ws_tmp/new")"
}

# The transcript directories of this home that hold something, relative to it. A session names what is in its home:
# only a Codex home's own name (24 hex digits, codex-home.ts) is taken, so none is a pattern, two words or an option.
transcripts() {
  for d in "$home"/.claude/projects "$home"/.calvin/codex/*/sessions; do
    d_=${d#"$home"/.calvin/codex/}
    case ${d_%/sessions} in "$d") ;; *[!0-9a-f]*) continue ;; ????????????????????????) ;; *) continue ;; esac
    [ -d "$d" ] && [ ! -L "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ] && printf '%s\n' "${d#"$home"/}"
  done
  return 0
}

# linked: prints the first link on the way to the transcripts. Through one, another directory would be saved as this
# conversation's, or written on a pull. What is linked inside them stays a link in the archive.
linked() {
  for d in "$home"/.claude "$home"/.claude/projects "$home"/.calvin "$home"/.calvin/codex \
    "$home"/.calvin/codex/???????????????????????? "$home"/.calvin/codex/????????????????????????/sessions; do
    [ -L "$d" ] || continue
    printf '%s' "${d#"$home"/}"
    return 0
  done
  return 1
}
if link=$(linked); then ws_failed history "$link is a link; left as it is"; exit 0; fi

case $op in
push)
  list=$(transcripts)
  [ -n "$list" ] || { printf 'history\tnone\n'; exit 0; }
  # The names are .claude/projects and .calvin/codex/<24 hex>/sessions (transcripts): no spaces, safe unquoted.
  # shellcheck disable=SC2086
  ws_in "$home" tar -czf "$tgz" -- $list || { ws_failed history "tar: $(ws_why 'failed')"; exit 0; }
  ws_in "$ws_tmp" curl -fsS --retry 2 --max-time 300 -H 'Content-Type: application/gzip' --upload-file "$tgz" "$url" -o /dev/null ||
    { ws_failed history "upload: $(ws_why 'failed')"; exit 0; }
  ws_ok history "$(wc -c <"$tgz" | tr -d ' ')"
  [ -z "$turn_url" ] || push_turn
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
