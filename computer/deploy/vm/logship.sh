#!/usr/bin/env bash
# The host's own logs to Axiom (work 163): Vector reads this computer's journal
# (the host's system units, PID 1 and the kernel) and posts it to the telemetry
# collector's /v1/logs with the host's telemetry credential. The collector
# holds the Axiom token (work 072: no Axiom credential on a computer).
#
# provision.sh runs `logship.sh install`: it installs a pinned Vector under
# /opt/oc-logship, this script as /usr/local/sbin/oc-logship, logship.yaml as
# the template, and two units:
#   oc-logship.service              Vector; before every start `oc-logship env`
#                                   renders its config and environment, or skips the start
#   oc-logship-credential.path      restarts it when the host writes a renewed credential
#
# Invariants:
# - Never fails provision: a failed download or install warns and leaves the
#   computer without shipping (and the previous Vector, if any, running).
# - No credential or no collector URL: the service is skipped, not failed.
# - The credential is only ever in /run/oc-logship/env (root, 0600), read by
#   systemd into Vector's environment; never on a command line or in a log.
# - Vector runs as a dynamic user in group systemd-journal: it reads the
#   journal and writes only its buffer (/var/lib/oc-logship) and /run/oc-logship.
# - Bounded: 256 MB of buffer (drop newest when full), 256 MB of memory, 20% of a CPU.
set -euo pipefail
cd /

VECTOR_VERSION=0.63.0
declare -A VECTOR_SHA256=(
  [x86_64]=f55cdc13e8e1f6930ba7e812d7791e0aa443a4caf7e5d830eec4051030d4a52c
  [aarch64]=c7f0139eda43604fa2d0beea811c00c48818615747d1ab55720f1be13101fabf
)
OPT=/opt/oc-logship
CONF=/etc/oc-logship
RUN=/run/oc-logship
ETC="${SP_ETC:-/etc/slack-presence}"
DATA="${SP_DATA:-/data}"
TELEMETRY="$DATA/state/telemetry"
UNIT=oc-logship.service

warn() { printf 'WARNING: logship: %s\n' "$*" >&2; }

# The last KEY=value of KEY in an env file (systemd's EnvironmentFile syntax, no
# expansion), without sourcing it: host.env holds the host token.
env_get() {
  local key=$1 file=$2 v
  [[ -r $file ]] || return 0
  v=$(grep -E "^[[:space:]]*(export[[:space:]]+)?$key=" "$file" | tail -1 | sed -E "s/^[^=]*=//; s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/") || true
  printf '%s' "$v"
}
first_line() { [[ -r $1 ]] && head -1 "$1" | tr -d '[:space:]' || true; }

install_vector() {
  local arch sha dir tmp tgz
  arch=$(uname -m)
  sha=${VECTOR_SHA256[$arch]:-}
  [[ -n $sha ]] || { warn "no Vector build pinned for $arch"; return 1; }
  dir="$OPT/vector-$VECTOR_VERSION"
  [[ -x $dir/bin/vector ]] && return 0
  tmp=$(mktemp -d)
  tgz="vector-$VECTOR_VERSION-$arch-unknown-linux-gnu.tar.gz"
  if ! curl --connect-timeout 15 --speed-limit 100000 --speed-time 20 --retry 5 --retry-delay 2 --retry-all-errors \
      -fsSL "https://github.com/vectordotdev/vector/releases/download/v$VECTOR_VERSION/$tgz" -o "$tmp/$tgz"; then
    rm -rf "$tmp"; warn "could not download Vector $VECTOR_VERSION"; return 1
  fi
  if ! echo "$sha  $tmp/$tgz" | sha256sum -c --quiet -; then
    rm -rf "$tmp"; warn "Vector $VECTOR_VERSION checksum mismatch"; return 1
  fi
  mkdir -p "$tmp/x" "$OPT"
  tar -xzf "$tmp/$tgz" -C "$tmp/x" --strip-components=2
  [[ -x $tmp/x/bin/vector ]] || { rm -rf "$tmp"; warn "no bin/vector in $tgz"; return 1; }
  rm -rf "$dir"
  mv "$tmp/x" "$dir"
  rm -rf "$tmp"
}

if [[ ${1:-} == install ]]; then
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  if ! install_vector; then
    warn "host logs are not shipped from this computer until the next provision"
    exit 0
  fi
  ln -sfn "vector-$VECTOR_VERSION" "$OPT/current"
  install -m 0755 "${BASH_SOURCE[0]}" /usr/local/sbin/oc-logship
  install -d -m 0755 "$CONF"
  install -m 0644 "$here/logship.yaml" "$CONF/vector.yaml.tmpl"
  cat > /etc/systemd/system/$UNIT <<EOF
# Written by deploy/vm/logship.sh install.
[Unit]
Description=Ship this computer's host logs to Axiom (through the telemetry collector)
After=network-online.target
Wants=network-online.target

[Service]
DynamicUser=yes
SupplementaryGroups=systemd-journal
StateDirectory=oc-logship
RuntimeDirectory=oc-logship
RuntimeDirectoryMode=0755
# Renders $RUN/vector.yaml and $RUN/env; exit 1 (no credential or URL) skips the start.
ExecCondition=+/usr/local/sbin/oc-logship env
EnvironmentFile=-$RUN/env
ExecStart=$OPT/current/bin/vector --config $RUN/vector.yaml
Restart=on-failure
RestartSec=30
Nice=10
MemoryMax=256M
CPUQuota=20%
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
EOF
  cat > /etc/systemd/system/oc-logship-credential.path <<EOF
# Written by deploy/vm/logship.sh install.
[Unit]
Description=Restart the host log shipper when the host's telemetry credential or collector URL changes

[Path]
PathChanged=$TELEMETRY/credential
PathChanged=$TELEMETRY/url
Unit=oc-logship-credential.service

[Install]
WantedBy=multi-user.target
EOF
  cat > /etc/systemd/system/oc-logship-credential.service <<EOF
# Written by deploy/vm/logship.sh install.
[Unit]
Description=Restart the host log shipper with the renewed credential

[Service]
Type=oneshot
ExecStart=/bin/systemctl restart $UNIT
EOF
  systemctl daemon-reload
  systemctl enable oc-logship-credential.path $UNIT
  systemctl restart oc-logship-credential.path $UNIT || warn "$UNIT did not start (journalctl -u $UNIT)"
  exit 0
fi

if [[ ${1:-} == env ]]; then
  # The welcome's credential and URL (the host writes them) win over host.env's;
  # host.local.env wins over host.env, as for the host itself.
  cred=$(first_line "$TELEMETRY/credential")
  [[ -n $cred ]] || cred=$(env_get SP_TELEMETRY_CREDENTIAL "$ETC/host.local.env")
  [[ -n $cred ]] || cred=$(env_get SP_TELEMETRY_CREDENTIAL "$ETC/host.env")
  url=$(env_get SP_TELEMETRY_URL "$ETC/host.local.env")
  [[ -n $url ]] || url=$(env_get SP_TELEMETRY_URL "$ETC/host.env")
  [[ -n $url ]] || url=$(first_line "$TELEMETRY/url")
  url=${url%/}
  if [[ -z $cred || ! $url =~ ^https?://[A-Za-z0-9.:-]+(/[A-Za-z0-9._~/-]*)?$ ]]; then
    echo "no telemetry credential or collector URL on this computer; not shipping host logs"
    exit 1
  fi
  region=$(env_get SP_REGION "$ETC/host.local.env")
  [[ -n $region ]] || region=$(env_get SP_REGION "$ETC/host.env")
  version=$(env_get SP_VERSION "$(readlink -f "${SP_CURRENT:-/opt/slack-presence/current}")/.sp-version.env")
  launch=$(first_line "$ETC/sp-launch")
  install -d -m 0755 "$RUN"
  sed "s|@SP_TELEMETRY_URL@|$url|" "$CONF/vector.yaml.tmpl" > "$RUN/vector.yaml.new"
  chmod 0644 "$RUN/vector.yaml.new"
  mv "$RUN/vector.yaml.new" "$RUN/vector.yaml"
  (
    umask 077
    printf 'OC_LOGSHIP_CREDENTIAL=%s\nSP_REGION=%s\nSP_VERSION=%s\nSP_LAUNCH=%s\n' "$cred" "${region:-unknown}" "${version:-unknown}" "${launch:-unknown}" > "$RUN/env.new"
  )
  mv "$RUN/env.new" "$RUN/env"
  exit 0
fi

echo "usage: $0 install|env" >&2
exit 2
