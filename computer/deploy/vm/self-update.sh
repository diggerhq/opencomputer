#!/usr/bin/env bash
# Keep an organization's computer on Calvin's latest release (work 052): pull,
# not push. deploy/update.sh publishes calvin-latest.bundle and then
# calvin-latest.version (the release's short commit) next to it; this checks
# the version every 5 minutes (and 2 minutes after boot, so a computer waking
# from parking catches up) and, when it differs from the running release,
# re-runs the boot script code-only: fetch the bundle, build the release,
# switch `current`, restart the host agent, which stops the runners of the
# previous release (src/host/release.ts): a turn in flight ends interrupted and
# the session starts on the new release at its next message.
#
# The host also asks for a check at once, when the gateway closes it with 4426
# (its protocol is no longer spoken): it creates $TRIGGER, which
# slack-presence-self-update.path watches. This script removes it as it starts.
#
# provision.sh runs `self-update.sh install`: it copies itself to
# /usr/local/sbin/slack-presence-self-update, run by
# slack-presence-self-update.timer.
#
# Invariants:
# - Only computers made by the backend (they have /root/calvin-computer.env) pull;
#   the hand-made host is updated by deploy/update.sh's push, as before.
# - The version URL is the bootstrap URL with calvin-latest.bundle replaced by
#   calvin-latest.version: a signed (SAS) URL must therefore be a container SAS.
# - A release named in /var/lib/slack-presence/refused is not pulled: sp-rollback
#   (deploy/vm/rollback.sh) wrote it there when it took this host back from it.
# - Never logs a token or a URL's query string.
set -euo pipefail

ENV_FILE="${CALVIN_COMPUTER_ENV:-/root/calvin-computer.env}"
BOOT_SCRIPT="${SP_BOOT_SCRIPT:-/opt/bootstrap/calvin-src/deploy/vm/azure-computer-boot.sh}"
CURRENT="${SP_ROOT:-/opt/slack-presence}/current"
TRIGGER="${SP_RUN:-/run/slack-presence}/update-now"

if [[ ${1:-} == install ]]; then
  install -m 0755 "${BASH_SOURCE[0]}" /usr/local/sbin/slack-presence-self-update
  cat > /etc/systemd/system/slack-presence-self-update.service <<UNIT
# Written by deploy/vm/self-update.sh install.
[Unit]
Description=Update Calvin to its latest published release
After=network-online.target
Wants=network-online.target
ConditionPathExists=$ENV_FILE

[Service]
Type=oneshot
Environment=SP_RUN=${SP_RUN:-/run/slack-presence}
ExecStart=/usr/local/sbin/slack-presence-self-update
UNIT
  cat > /etc/systemd/system/slack-presence-self-update.timer <<UNIT
# Written by deploy/vm/self-update.sh install.
[Unit]
Description=Check for a new Calvin release

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
RandomizedDelaySec=60

[Install]
WantedBy=timers.target
UNIT
  cat > /etc/systemd/system/slack-presence-self-update.path <<UNIT
# Written by deploy/vm/self-update.sh install: the host asks for an update now (close 4426).
[Unit]
Description=Update Calvin when its host agent asks
ConditionPathExists=$ENV_FILE

[Path]
PathExists=$TRIGGER

[Install]
WantedBy=paths.target
UNIT
  systemctl daemon-reload
  systemctl enable --now slack-presence-self-update.timer
  systemctl enable --now slack-presence-self-update.path
  exit 0
fi

rm -f "$TRIGGER" # first: while it exists the path unit starts this again
[[ -r $ENV_FILE ]] || { echo "no $ENV_FILE: not a computer made by the backend; nothing to do"; exit 0; }
BOOTSTRAP_URL="" CLIENT_ID=""
while IFS='=' read -r k v; do
  case $k in BOOTSTRAP_URL) BOOTSTRAP_URL=$v ;; CLIENT_ID) CLIENT_ID=$v ;; esac
done < "$ENV_FILE"
[[ $BOOTSTRAP_URL == *calvin-latest.bundle* ]] || { echo "bootstrap URL does not name calvin-latest.bundle; not updating"; exit 0; }
version_url="${BOOTSTRAP_URL/calvin-latest.bundle/calvin-latest.version}"

fetch() {
  if [[ $1 == *sig=* ]]; then
    curl -fsS -m 30 --retry 3 "$1"
  else
    local q="api-version=2018-02-01&resource=https%3A%2F%2Fstorage.azure.com%2F${CLIENT_ID:+&client_id=$CLIENT_ID}" tok
    tok="$(curl -fsS -m 10 -H Metadata:true "http://169.254.169.254/metadata/identity/oauth2/token?$q" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')" || return 1
    curl -fsS -m 30 --retry 3 -H @<(printf 'Authorization: Bearer %s\nx-ms-version: 2023-11-03\n' "$tok") "$1"
  fi
}

want="$(fetch "$version_url" 2>/dev/null | tr -d '[:space:]')" || { echo "could not read ${version_url%%\?*}"; exit 0; }
[[ $want =~ ^[0-9a-f]{7,40}$ ]] || { echo "published version '${want:0:40}' is not a commit; not updating"; exit 0; }
have="$(basename "$(readlink "$CURRENT" 2>/dev/null || echo none)")"
if [[ $have == "$want"* || $want == "$have"* ]]; then exit 0; fi
# A release this host was taken back from by hand (deploy/vm/rollback.sh) is
# not pulled again: the next one is. Forgotten once the published release is
# another, so the file never holds more than what is refused now.
REFUSED="${SP_REFUSED:-/var/lib/slack-presence/refused}"
if [[ -s $REFUSED ]]; then
  while read -r refused; do
    if [[ -n $refused && ( $refused == "$want"* || $want == "$refused"* ) ]]; then
      echo "published release $want was rolled back on this host (sp-rollback); staying on $have"
      exit 0
    fi
  done < "$REFUSED"
  rm -f "$REFUSED"
fi
[[ -f $BOOT_SCRIPT ]] || { echo "no $BOOT_SCRIPT yet (first boot still running?)"; exit 0; }
echo "updating Calvin: $have -> $want"
CODE_ONLY=1 BOOTSTRAP_FETCH=1 bash "$BOOT_SCRIPT"
echo "now on $(basename "$(readlink "$CURRENT")")"
