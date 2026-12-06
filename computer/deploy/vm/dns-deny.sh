#!/usr/bin/env bash
# Sessions cannot resolve public file-drop and paste hosts (tmpfiles.org,
# transfer.sh, 0x0.st, ...). An agent asked for "a download link" once
# uploaded a person's files to one from the shell, which publishes them; the
# way to hand over a file is send_file (src/runner/send-file.ts).
#
# provision.sh runs `dns-deny.sh install`: it installs dnsmasq-base (the
# binary alone; the dnsmasq package would start a resolver on port 53), copies
# itself to /usr/local/sbin/slack-presence-dns-deny, writes the resolver's
# config and starts slack-presence-dns-deny.service. That unit runs dnsmasq on
# 127.0.0.1:$PORT as a dynamic user, forwarding to /etc/resolv.conf's servers
# and answering NXDOMAIN for the hosts below and their subdomains. Once it is
# up, a nat rule redirects every DNS query of the agent's uid (port 53, UDP and
# TCP, to any address) to it. That covers runners on the host and sessions in
# containers alike: pasta's sockets are the agent's (provision.sh, the IMDS
# block). dnsmasq's own queries are another uid's and go out as before.
#
# It fails open: the rule is added after dnsmasq is up and removed whenever it
# stops, so a dead resolver never cuts the sessions' DNS. It is a guardrail
# against a model that means well, not a boundary: an IP address, DNS over
# HTTPS or a host not listed still gets through.
#
#   dns-deny.sh install                     install the script, the resolver and its unit, and start it
#   dns-deny.sh remove                      stop and remove it all, rule included (rollback)
#   dns-deny.sh status                      the unit, the rule and a lookup of a listed host
#   dns-deny.sh --print-conf                print the resolver's config (tests)
#   slack-presence-dns-deny rules add|del   the redirect (the unit's ExecStartPost and ExecStopPost)
set -euo pipefail

AGENT_UID="${AGENT_UID:-1500}"
PORT=5399
UNIT=slack-presence-dns-deny.service
CONF=/etc/slack-presence/dns-deny.conf
SBIN=/usr/local/sbin/slack-presence-dns-deny

# Public, anonymous file-drop and paste hosts: an upload there is a public link.
# Not general storage a person may use on purpose (GitHub, S3, Drive, Dropbox).
HOSTS=(
  tmpfiles.org transfer.sh 0x0.st file.io catbox.moe gofile.io pixeldrain.com
  temp.sh bashupload.com oshi.at uguu.se filebin.net x0.at tmpfile.link
  termbin.com pastebin.com paste.rs paste.ee dpaste.com dpaste.org hastebin.com
  ix.io sprunge.us
)

print_conf() {
  cat <<EOF
# Written by deploy/vm/dns-deny.sh; rewritten on every provision.
port=$PORT
listen-address=127.0.0.1
bind-interfaces
resolv-file=/etc/resolv.conf
no-hosts
dns-forward-max=1000
EOF
  local h
  for h in "${HOSTS[@]}"; do echo "address=/$h/"; done
}

rule() { iptables -t nat "$1" OUTPUT -p "$2" --dport 53 -m owner --uid-owner "$AGENT_UID" -j REDIRECT --to-ports "$PORT"; }

rules() {
  local p
  for p in udp tcp; do
    case $1 in
      add) rule -C "$p" 2>/dev/null || rule -A "$p" ;;
      del) while rule -C "$p" 2>/dev/null; do rule -D "$p"; done ;;
      *) echo "usage: rules add|del" >&2; exit 2 ;;
    esac
  done
}

# write_if_changed <path> <mode>: content on stdin; returns 0 if it changed.
write_if_changed() {
  local path=$1 mode=$2 tmp
  tmp="$(mktemp "$path.XXXXXX")" && cat > "$tmp" && chmod "$mode" "$tmp" || exit 1
  if cmp -s "$tmp" "$path"; then rm -f "$tmp"; chmod "$mode" "$path"; return 1; fi
  mv -f "$tmp" "$path" || exit 1
}

install_all() {
  if ! command -v dnsmasq >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -q
    apt-get install -y -q --no-install-recommends dnsmasq-base
  fi
  install -m 0755 "${BASH_SOURCE[0]}" "$SBIN"
  install -d -m 0755 "$(dirname "$CONF")"
  local changed=0
  print_conf | write_if_changed "$CONF" 0644 && changed=1
  write_if_changed /etc/systemd/system/$UNIT 0644 <<EOF && changed=1
# Written by deploy/vm/dns-deny.sh install.
[Unit]
Description=Sessions' DNS without public file-drop and paste hosts
After=network-online.target
Wants=network-online.target
Before=user@$AGENT_UID.service slack-presence-host.service

[Service]
Type=forking
DynamicUser=yes
RuntimeDirectory=sp-dns-deny
PIDFile=/run/sp-dns-deny/dnsmasq.pid
ExecStart=/usr/sbin/dnsmasq --conf-file=$CONF --user= --group= --pid-file=/run/sp-dns-deny/dnsmasq.pid
ExecStartPost=+$SBIN rules add
ExecStopPost=+$SBIN rules del
Environment=AGENT_UID=$AGENT_UID
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$UNIT"
  if (( changed )); then systemctl restart "$UNIT"; else systemctl start "$UNIT"; fi
  status
}

remove_all() {
  systemctl disable --now "$UNIT" 2>/dev/null || true
  rules del
  rm -f /etc/systemd/system/$UNIT "$CONF" "$SBIN"
  systemctl daemon-reload
}

status() {
  echo "$UNIT: $(systemctl is-active "$UNIT" || true)"
  echo "redirect rules: $(iptables -t nat -S OUTPUT | grep -c -- "--to-ports $PORT" || true)"
  echo "tmpfiles.org as uid $AGENT_UID: $(setpriv --reuid="$AGENT_UID" --regid="$AGENT_UID" --clear-groups getent hosts tmpfiles.org >/dev/null && echo resolves || echo blocked)"
}

main() {
  case ${1:-} in
    --print-conf) print_conf; return ;;
  esac
  [[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
  case ${1:-} in
    install) install_all ;;
    remove) remove_all ;;
    status) status ;;
    rules) rules "${2:-}" ;;
    *) sed -n '/^#   dns-deny.sh install/,/^#   slack-presence-dns-deny/p' "${BASH_SOURCE[0]}" >&2; exit 2 ;;
  esac
}

[[ ${BASH_SOURCE[0]} != "$0" ]] || main "$@"
