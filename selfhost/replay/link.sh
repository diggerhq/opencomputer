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
F=${1:?usage: link.sh <file with SP_GATEWAY_URL, SP_HOST_ID, SP_HOST_TOKEN>}
H=/etc/opencomputer/selfhost.env
U=$(id -u oc-gateway)
sudo -u oc-gateway env XDG_RUNTIME_DIR=/run/user/$U systemctl --user disable --now opencomputer-gateway.service 2>/dev/null || true
sudo systemctl stop slack-presence-host
for name in SP_GATEWAY_URL SP_HOST_ID SP_HOST_TOKEN; do
  grep -q "^$name=" "$F" || { echo "$F has no $name"; exit 1; }
  sudo sh -c "grep -v '^$name=' $H > $H.new; grep '^$name=' '$F' >> $H.new; cat $H.new > $H; rm $H.new"
done
# a saved identity wins over the settings: the host would dial the platform it linked to before
sudo find /var/lib /etc/opencomputer -name identity.json -path '*state*' -delete 2>/dev/null || true
sudo systemctl start slack-presence-host
sleep 5
sudo journalctl -u slack-presence-host -n 20 --no-pager | grep -i -E 'hello|linked|ready|refus|error|close' | cut -c1-200 || true
echo LINK_DONE
