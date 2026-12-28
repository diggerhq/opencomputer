#!/bin/sh
# Links this machine's host to a platform somewhere else, after `up.sh`, so a replay crosses the real hop between
# host and platform (selfhost/replay/README.md). The local gateway is stopped: one host, one platform.
#
#   link.sh <file>      the file holds SP_GATEWAY_URL, SP_HOST_ID and SP_HOST_TOKEN, one `NAME=value` a line (mode 600)
#
# The platform must send its Slack calls and its telemetry to this machine's stand-in (how is the platform's own
# matter), and the host's telemetry credential must name the platform's org (`ORG=<org> up.sh` makes it so).
# Then: `GATEWAY=<the platform's address> ./all.sh`.
set -eu
umask 077
F=${1:?usage: link.sh <file with SP_GATEWAY_URL, SP_HOST_ID, SP_HOST_TOKEN>}
H=/etc/opencomputer/selfhost.env
for name in SP_GATEWAY_URL SP_HOST_ID SP_HOST_TOKEN; do
  sudo grep -q "^$name=" "$F" || { echo "$F has no $name" >&2; exit 1; }
done
ID=$(sudo sed -n 's/^SP_HOST_ID=//p' "$F")
# the host's data directory, as its unit sets it: the saved identity is <SP_DATA>/state/identity.json
DATA=$(systemctl show slack-presence-host -p Environment --value | tr ' ' '\n' | sed -n 's/^SP_DATA=//p')
[ -n "$DATA" ] || { echo "slack-presence-host's unit sets no SP_DATA" >&2; exit 1; }
U=$(id -u oc-gateway)
sudo -u oc-gateway env XDG_RUNTIME_DIR=/run/user/$U systemctl --user disable --now opencomputer-gateway.service 2>/dev/null || true
sudo systemctl stop slack-presence-host
# the new file holds the host token: made 0600 by root's umask before a byte is written, then moved over the old
sudo sh -c "umask 077; grep -v -E '^(SP_GATEWAY_URL|SP_HOST_ID|SP_HOST_TOKEN)=' $H > $H.new; grep -E '^(SP_GATEWAY_URL|SP_HOST_ID|SP_HOST_TOKEN)=' '$F' >> $H.new; chown --reference=$H $H.new; chmod --reference=$H $H.new; mv $H.new $H"
# a saved identity wins over the settings: the host would dial the platform it linked to before
sudo rm -f "$DATA/state/identity.json"
SINCE=$(date '+%Y-%m-%d %H:%M:%S')
sudo systemctl start slack-presence-host
n=0
until sudo journalctl -u slack-presence-host --since "$SINCE" --no-pager | grep -q "connected to .* as $ID\$"; do
  n=$((n + 1))
  if [ "$n" -gt 30 ]; then
    echo "the host did not link in 60 s; its last lines:" >&2
    sudo journalctl -u slack-presence-host --since "$SINCE" -n 15 --no-pager | cut -c1-200 >&2
    exit 1
  fi
  sleep 2
done
echo "linked as $ID"
