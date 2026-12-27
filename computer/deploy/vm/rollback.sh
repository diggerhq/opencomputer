#!/usr/bin/env bash
# sp-rollback: take this host back to a release it still has built, by hand
# (work 214, section 1). For when nothing else reaches it: run it as root over
# SSH or the serial console. It needs no network, no gateway and no storage;
# it switches `current` and restarts the host agent, as provision.sh does at
# the end of an update.
#
#   sp-rollback            to the release that was replaced last
#   sp-rollback <version>  to that release (its first characters are enough)
#   sp-rollback list       the releases built here, the current one, what is refused
#   sp-rollback allow      forget what is refused
#
# The release it leaves is written to $REFUSED: self-update.sh does not pull
# a refused release, or this host would be back on it within 5 minutes. A
# newer release is pulled as usual, and a pushed update (deploy/update.sh) is
# deliberate and not refused.
#
# provision.sh installs this as /usr/local/sbin/sp-rollback from the release
# being LEFT, not the one arriving: the copy on a host is always one from a
# release that ran there, so a release cannot break the tool that undoes it.
#
# Not undone: units and files a release changed outside its directory. The
# rollback from the deploy repository runs the old release's provision.sh
# after the switch for that; from here, run it by hand if the host needs it.
set -euo pipefail
SP_ROOT="${SP_ROOT:-/opt/slack-presence}"
RELEASES="$SP_ROOT/releases" CURRENT="$SP_ROOT/current"
REFUSED="${SP_REFUSED:-/var/lib/slack-presence/refused}"
LOCK="${SP_PROVISION_LOCK:-/run/slack-presence-provision.lock}"

on="$(basename "$(readlink -f "$CURRENT" 2>/dev/null || echo none)")"
case ${1:-} in
  list)
    for r in "$RELEASES"/*/; do
      [[ -f $r/.sp-ready ]] || continue
      v="$(basename "$r")" note=""
      [[ $v != "$on" ]] || note=" (current)"
      [[ ! -f $r/.sp-superseded ]] || note="$note (replaced $(date -r "$r/.sp-superseded" '+%Y-%m-%d %H:%M'))"
      ! grep -qsx "$v" "$REFUSED" || note="$note (refused)"
      echo "$v$note"
    done
    exit 0 ;;
  allow) rm -f "$REFUSED"; echo "nothing is refused"; exit 0 ;;
  -*) sed -n '2,14p' "${BASH_SOURCE[0]}" >&2; exit 2 ;;
esac

if [[ -n ${1:-} ]]; then
  matches=()
  for r in "$RELEASES/$1"*/; do [[ -f $r/.sp-ready ]] && matches+=("$(basename "$r")"); done
  (( ${#matches[@]} == 1 )) || { echo "sp-rollback: ${#matches[@]} built releases start with '$1' (sp-rollback list)" >&2; exit 1; }
  to="${matches[0]}"
else
  # The release replaced last: the newest .sp-superseded.
  to=""
  while read -r marker; do
    r="$(dirname "$marker")"
    [[ -f $r/.sp-ready && $(basename "$r") != "$on" ]] && { to="$(basename "$r")"; break; }
  done < <(ls -t "$RELEASES"/*/.sp-superseded 2>/dev/null || true)
  [[ -n $to ]] || { echo "sp-rollback: no replaced release is built here (sp-rollback list)" >&2; exit 1; }
fi
[[ $to != "$on" ]] || { echo "already on $to"; exit 0; }

# provision.sh's lock: an update still running would switch forward again
# after this. Two minutes at most, then go on without it.
exec 9>"$LOCK"
flock -w 120 9 || echo "sp-rollback: an update still holds $LOCK after 2 minutes; going on without it" >&2
if [[ -d $RELEASES/$on ]]; then touch "$RELEASES/$on/.sp-superseded"; fi
rm -f "$RELEASES/$to/.sp-superseded"
ln -sfn "$RELEASES/$to" "$CURRENT.tmp" && mv -T "$CURRENT.tmp" "$CURRENT"
if [[ $on != none ]]; then
  install -d -m 0755 "$(dirname "$REFUSED")"
  grep -qsx "$on" "$REFUSED" || echo "$on" >> "$REFUSED"
fi
systemctl restart slack-presence-host.service
echo "current: $on -> $to; $on is refused until 'sp-rollback allow' or a newer release"
