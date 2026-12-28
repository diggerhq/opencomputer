#!/usr/bin/env bash
# CI runners on the computer (work 168): GitHub Actions jobs in Cloud
# Hypervisor VMs, cloned from a golden image, run by the oc-ci service
# (src/ci/main.ts) as user oc-ci in ci.slice (limits.sh).
#
#   ci-runner.sh install    every provision and code-only update (provision.sh): what CI would
#                           need, installed and checked, but nothing started and nothing carved
#                           out unless CI is on here
#   ci-runner.sh enable     turn CI on: the marker, ci.slice (slack-presence-limits), the services
#   ci-runner.sh disable    turn CI off: stop the services (running jobs are cancelled), the
#                           marker and ci.slice gone, the sessions' limits back
#   ci-runner.sh apply      what the platform wants (work 168 PR 4): the host agent writes `on` or
#                           `off` to $SP_RUN/ci-want when the gateway's `ci-marker` says so, and
#                           oc-ci-want.path runs this, which enables or disables when it differs
#   ci-runner.sh vmm        only what ci-golden/build.sh --base/--layer need, on any Ubuntu with
#                           KVM (CI's golden build on a GitHub runner, ci-golden.yml): user oc-ci
#                           (it owns the taps), the pinned VMM and firmware, oc-ci-vm and a
#                           ci.env of defaults (when missing); no service, no sudoers
#
# CI is on when /etc/opencomputer/ci.enabled exists; the platform sets it for an
# organization on Max that turned CI on, and removes it when either stops being
# so. Without it, `install` changes nothing a session notices: no ci.slice, no
# lower session limits, no service running, no rules.
#
# What `install` puts down (each step a no-op when already so):
#   user oc-ci (system, no home, groups kvm), group kvm if missing
#   kvm_amd / kvm_intel loaded (and on boot) when the CPU has svm / vmx; without
#     either, /etc/opencomputer/ci.no-kvm says so and oc-ci.service never starts
#     (ConditionPathExists=/dev/kvm)
#   /usr/local/libexec/oc-ci/{cloud-hypervisor,ch-remote}, /usr/local/share/oc-ci/CLOUDHV.fd:
#     pinned releases, sha256-checked, downloaded only when the file differs
#   /usr/local/libexec/oc-ci/oc-ci-vm (deploy/vm/ci-vm.sh), root's, the only thing oc-ci
#     runs as root, by the one line in /etc/sudoers.d/oc-ci
#   /usr/local/libexec/oc-ci/oc-ci-disk (deploy/vm/ci-disk.sh) with oc-ci-disk.service (before
#     oc-ci) and oc-ci-disk.timer (every 2 minutes): CI's own disk at LUN 1, when the gateway
#     attached one, mounted at /ci and made OC_CI_ROOT; without it CI uses /data/ci
#   /data/ci/{golden,clones,logs} (oc-ci, 0750), /dev/shm/oc-ci and /run/oc-ci-vm (tmpfiles),
#     /dev/userfaultfd to group oc-ci (udev; the VMM's on-demand restore)
#   /etc/opencomputer/ci.env (only when missing: the operator's settings, src/ci/config.ts)
#   oc-ci-net.service (the host's rules for clones, ci-vm.sh host-net) and oc-ci.service
#   oc-ci-golden.service and .timer (every 30 minutes): the golden the release pins
#     (deploy/ci-golden.pin), pulled and snapshotted when golden/current is not it
#     (deploy/vm/ci-golden-pull.sh; nothing while CI is off or without a pin). Started
#     without waiting by install and enable while CI is on: a pull takes minutes
#
# A running oc-ci is restarted onto the new release only when it has no clone;
# with clones it keeps its code until the next update finds it idle, since a
# restart cancels every running job.
set -euo pipefail

SP_CURRENT="${SP_CURRENT:-/opt/slack-presence/current}"
AGENT_USER="${AGENT_USER:-agent}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ETC=/etc/opencomputer
MARKER=$ETC/ci.enabled
SP_RUN="${SP_RUN:-/run/slack-presence}"
WANT=$SP_RUN/ci-want
NO_KVM=$ETC/ci.no-kvm
CI_ENV=$ETC/ci.env
LIBEXEC=/usr/local/libexec/oc-ci
SHARE=/usr/local/share/oc-ci
CI_ROOT=/data/ci
UNITS=/etc/systemd/system
USER_=oc-ci

# Pinned: work 168's POC ran these. A bump is a new URL and its sha256 here.
CH_VERSION=v55.0
CH_URL=https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/$CH_VERSION
CH_SHA256=ce7133bf535ed5a4e2a63ea1f26025445a5b1241f73ddfb81ff2fbcb2e803a59
CH_REMOTE_SHA256=2a77651c6a628a5a0edf9ec07b79a2996104577662489ec670ae65511f17ba69
FW_URL=https://github.com/cloud-hypervisor/edk2/releases/download/ch-97eeb7b09/CLOUDHV.fd
FW_SHA256=dc2fc8f0e43b96712d9fccc52a3a590769606412b3e1bc911d217addd3bef624
DL=(--connect-timeout 15 --speed-limit 100000 --speed-time 20 --retry 5 --retry-delay 2 --retry-all-errors)

log() { printf '== ci-runner: %s\n' "$*"; }
warn() { printf 'WARNING: ci-runner: %s\n' "$*" >&2; }
die() { printf 'ERROR: ci-runner: %s\n' "$*" >&2; exit 1; }

# The host's group (the control socket's): sp-host once sp-host.sh migrated this computer, else the agent's.
host_group() { if getent group sp-host >/dev/null; then echo sp-host; else id -gn "$AGENT_USER"; fi; }

CHANGED=0
# Write stdin to $1 (mode $2) when it differs; CHANGED=1 when it did (not from a pipeline's subshell).
put() {
  local dst=$1 mode=${2:-0644} tmp
  tmp="$(mktemp)"
  cat > "$tmp"
  if [[ -f "$dst" ]] && cmp -s "$tmp" "$dst"; then rm -f "$tmp"; return 0; fi
  install -D -m "$mode" "$tmp" "$dst"
  rm -f "$tmp"
  CHANGED=1
}

# Download $1 to $3 unless $3 has sha256 $2 already; verify before installing.
pinned() {
  local url=$1 sha=$2 dst=$3 mode=$4 tmp
  if [[ -f "$dst" ]] && echo "$sha  $dst" | sha256sum -c --status; then return 0; fi
  log "downloading $(basename "$url")"
  tmp="$(mktemp -d)"
  curl "${DL[@]}" -fsSL "$url" -o "$tmp/f" || { rm -rf "$tmp"; die "download failed: $url"; }
  echo "$sha  $tmp/f" | sha256sum -c --status || { rm -rf "$tmp"; die "sha256 mismatch: $url"; }
  install -D -m "$mode" -o root -g root "$tmp/f" "$dst"
  rm -rf "$tmp"
}

kvm() {
  local mod=
  if grep -qw svm /proc/cpuinfo; then mod=kvm_amd; elif grep -qw vmx /proc/cpuinfo; then mod=kvm_intel; fi
  if [[ -z "$mod" ]]; then
    echo "no svm or vmx in /proc/cpuinfo: no nested virtualization on this machine, so no CI VMs" > "$NO_KVM"
    rm -f /etc/modules-load.d/oc-ci-kvm.conf
    return 0
  fi
  echo "$mod" | put /etc/modules-load.d/oc-ci-kvm.conf
  if [[ ! -e /dev/kvm ]]; then
    modprobe "$mod" || { echo "modprobe $mod failed" > "$NO_KVM"; warn "modprobe $mod failed; CI cannot run here"; return 0; }
  fi
  rm -f "$NO_KVM"
}

# The user, KVM, the pinned VMM and firmware, and the root helper: what any VM of CI needs.
install_vmm() {
  install -d -m 0755 "$ETC"
  getent group kvm >/dev/null || groupadd --system kvm
  if ! id "$USER_" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$USER_"
  fi
  usermod -a -G kvm "$USER_"
  kvm

  install -d -m 0755 "$LIBEXEC" "$SHARE"
  pinned "$CH_URL/cloud-hypervisor-static" "$CH_SHA256" "$LIBEXEC/cloud-hypervisor" 0755
  pinned "$CH_URL/ch-remote-static" "$CH_REMOTE_SHA256" "$LIBEXEC/ch-remote" 0755
  pinned "$FW_URL" "$FW_SHA256" "$SHARE/CLOUDHV.fd" 0644
  install -m 0755 -o root -g root "$HERE/ci-vm.sh" "$LIBEXEC/oc-ci-vm"

  # oc-ci-vm reads it (and must find it); its defaults are the settings' defaults.
  [[ -f "$CI_ENV" ]] || cat > "$CI_ENV" <<'EOF'
# oc-ci settings (work 168; src/ci/config.ts, README "CI runners"). Kept across updates.
# OC_CI_ROOT is oc-ci-disk's (deploy/vm/ci-disk.sh): /ci on CI's own disk, else /data/ci.
# Set it to any other path to keep it yours.
# OC_CI_ROOT=/data/ci
# OC_CI_SLOTS=4
# OC_CI_GOLDEN=current
# OC_CI_RESTORE_MODE=ondemand_no_background_fetch_pages
EOF
  chmod 0644 "$CI_ENV"
}

install_all() {
  install_vmm
  install -m 0755 -o root -g root "$HERE/ci-disk.sh" "$LIBEXEC/oc-ci-disk"

  local sudoers tmp
  sudoers="# Written by deploy/vm/ci-runner.sh: oc-ci's one root command (it validates its arguments).
$USER_ ALL=(root) NOPASSWD: $LIBEXEC/oc-ci-vm"
  tmp="$(mktemp)"; printf '%s\n' "$sudoers" > "$tmp"
  visudo -cqf "$tmp" || { rm -f "$tmp"; die "the sudoers line does not parse"; }
  rm -f "$tmp"
  printf '%s\n' "$sudoers" | put /etc/sudoers.d/oc-ci 0440

  printf '%s\n' "# Written by deploy/vm/ci-runner.sh." \
    "d /dev/shm/oc-ci 0700 $USER_ $USER_ -" \
    "d /run/oc-ci-vm 0755 root root -" | put /etc/tmpfiles.d/oc-ci.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/oc-ci.conf

  # Cloud Hypervisor's on-demand restore (userfaultfd) as a user: the device, not the sysctl.
  printf '%s\n' "# Written by deploy/vm/ci-runner.sh." 'KERNEL=="userfaultfd", GROUP="oc-ci", MODE="0660"' \
    | put /etc/udev/rules.d/90-oc-ci-userfaultfd.rules
  if [[ -e /dev/userfaultfd ]]; then chgrp "$USER_" /dev/userfaultfd && chmod 0660 /dev/userfaultfd; fi

  if [[ -d /data ]]; then
    install -d -m 0750 -o "$USER_" -g "$USER_" "$CI_ROOT" "$CI_ROOT/golden" "$CI_ROOT/clones" "$CI_ROOT/logs"
  fi


  local group; group="$(host_group)"
  CHANGED=0
  put "$UNITS/oc-ci-net.service" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: the host's network rules for CI clones (work 168)
ConditionPathExists=$MARKER
After=network-online.target
Before=oc-ci.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=$LIBEXEC/oc-ci-vm host-net up
ExecStop=$LIBEXEC/oc-ci-vm host-net down

[Install]
WantedBy=multi-user.target
EOF
  put "$UNITS/oc-ci-disk.service" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: CI's own disk at /ci, and OC_CI_ROOT (work 168)
After=local-fs.target
Before=oc-ci.service

[Service]
Type=oneshot
ExecStart=$LIBEXEC/oc-ci-disk run

[Install]
WantedBy=multi-user.target
EOF
  put "$UNITS/oc-ci-disk.timer" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: mount CI's disk once the gateway hot-attaches it

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min

[Install]
WantedBy=timers.target
EOF
  put "$UNITS/oc-ci.service" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: GitHub Actions jobs in CI VMs (work 168)
ConditionPathExists=$MARKER
ConditionPathExists=/dev/kvm
ConditionPathExists=$UNITS/ci.slice
Requires=oc-ci-net.service
Wants=oc-ci-disk.service
After=oc-ci-net.service oc-ci-disk.service network-online.target slack-presence-limits.service
# /ci (CI's disk) is not required: oc-ci-disk.service points OC_CI_ROOT at /data/ci without it.
RequiresMountsFor=/data

[Service]
Type=simple
User=$USER_
Group=$USER_
SupplementaryGroups=kvm
Slice=ci.slice
WorkingDirectory=$SP_CURRENT
Environment=OC_CI_GROUP=$group
EnvironmentFile=-$CI_ENV
ExecStartPre=+/usr/bin/install -d -o $USER_ -g $group -m 2750 /run/oc-ci
ExecStart=$SP_CURRENT/node_modules/.bin/tsx src/ci/main.ts serve
Restart=on-failure
RestartSec=5
# SIGTERM drains with cancel: every clone stopped and its namespace removed.
KillMode=mixed
TimeoutStopSec=90
ProtectSystem=full
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
EOF
  put "$UNITS/oc-ci-golden.service" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: the release's golden, pulled and snapshotted (work 168)
ConditionPathExists=$MARKER
ConditionPathExists=/dev/kvm
After=network-online.target oc-ci-disk.service oc-ci-net.service
RequiresMountsFor=/data

[Service]
Type=oneshot
Environment=SP_CURRENT=$SP_CURRENT
ExecStart=/usr/bin/bash $SP_CURRENT/deploy/vm/ci-golden-pull.sh
EOF
  put "$UNITS/oc-ci-golden.timer" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: retry the release's golden (a failed pull, a restart that waited for jobs)

[Timer]
OnBootSec=5min
OnUnitInactiveSec=30min

[Install]
WantedBy=timers.target
EOF
  local units_changed=$CHANGED
  # The platform's switch (`apply`): the host agent writes $WANT; root acts on it.
  CHANGED=0
  put "$UNITS/oc-ci-want.path" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: the platform's CI switch, written by the host agent (work 168)

[Path]
PathChanged=$WANT
Unit=oc-ci-want.service

[Install]
WantedBy=multi-user.target
EOF
  put "$UNITS/oc-ci-want.service" <<EOF
# Written by deploy/vm/ci-runner.sh.
[Unit]
Description=oc-ci: turn CI on or off as the platform wants (work 168)

[Service]
Type=oneshot
Environment=SP_CURRENT=$SP_CURRENT AGENT_USER=$AGENT_USER SP_RUN=$SP_RUN
ExecStart=/usr/bin/bash $SP_CURRENT/deploy/vm/ci-runner.sh apply
EOF
  if (( CHANGED )); then units_changed=1; fi
  if (( units_changed )); then systemctl daemon-reload; fi
  udevadm control --reload 2>/dev/null || true
  systemctl enable -q oc-ci-net.service oc-ci.service oc-ci-disk.service
  systemctl enable -q --now oc-ci-disk.timer oc-ci-want.path oc-ci-golden.timer
  # CI's disk now rather than at the next tick; a failure leaves CI on /data/ci.
  "$LIBEXEC/oc-ci-disk" run || warn "oc-ci-disk failed; CI stays on its current root"

  if [[ -f "$MARKER" ]]; then
    command -v qemu-img >/dev/null || apt_qemu
    start_or_refresh "$units_changed"
  fi
  log "installed (CI $( [[ -f $MARKER ]] && echo on || echo off ); KVM $( [[ -e /dev/kvm ]] && echo yes || echo no ))"
}

apt_qemu() {
  log "qemu-utils (qemu-img, the clones' overlays)"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends qemu-utils
}

idle() {
  local s
  s="$(cd "$SP_CURRENT" && OC_CI_CONTROL=/run/oc-ci/control.sock ./node_modules/.bin/tsx src/ci/main.ts status 2>/dev/null)" || return 1
  jq -e '.ok and (.clones | length == 0)' >/dev/null <<<"$s"
}

# CI on: rules up (idempotent, never torn down while clones run), the release's golden
# pulled in the background, and the service started, or restarted onto this release when
# it has nothing running.
start_or_refresh() {
  local units_changed=$1
  if systemctl is-active -q oc-ci-net.service; then "$LIBEXEC/oc-ci-vm" host-net up; else systemctl start oc-ci-net.service; fi
  systemctl start --no-block oc-ci-golden.service
  [[ -e /dev/kvm && -f "$UNITS/ci.slice" ]] || { warn "CI is on but $( [[ -e /dev/kvm ]] || echo 'no /dev/kvm' ) $( [[ -f $UNITS/ci.slice ]] || echo 'no ci.slice (run slack-presence-limits)' ); oc-ci not started"; return 0; }
  if ! systemctl is-active -q oc-ci.service; then systemctl start oc-ci.service; return 0; fi
  if idle; then
    systemctl restart oc-ci.service
  else
    warn "oc-ci has jobs running; it keeps its code$( (( units_changed )) && echo ' and unit' ) until an update finds it idle"
  fi
}

case "${1:-}" in
  install)
    install_all
    ;;
  vmm)
    install_vmm
    [[ -e /dev/kvm ]] || die "no /dev/kvm ($(cat "$NO_KVM" 2>/dev/null || echo 'KVM did not load'))"
    log "VMM installed ($CH_VERSION)"
    ;;
  enable)
    install_all
    [[ -e /dev/kvm ]] || die "no /dev/kvm ($(cat "$NO_KVM" 2>/dev/null || echo 'KVM did not load')); CI stays off"
    touch "$MARKER"
    command -v qemu-img >/dev/null || apt_qemu
    /usr/local/sbin/slack-presence-limits
    [[ -f "$UNITS/ci.slice" ]] || warn "slack-presence-limits wrote no ci.slice (fewer than 8 CPUs?); oc-ci will not start"
    start_or_refresh 0
    log "CI on"
    ;;
  disable)
    systemctl stop oc-ci.service oc-ci-net.service 2>/dev/null || true
    rm -f "$MARKER"
    [[ -x /usr/local/sbin/slack-presence-limits ]] && /usr/local/sbin/slack-presence-limits
    log "CI off"
    ;;
  apply)
    # Only `on` or `off`, from the host agent; anything else (or no file) leaves CI as it is.
    want="$(head -c 8 "$WANT" 2>/dev/null | tr -d '[:space:]')" || want=
    case "$want" in
      on) if [[ -f "$MARKER" ]]; then log "CI on already"; else exec bash "${BASH_SOURCE[0]}" enable; fi ;;
      off) if [[ -f "$MARKER" ]]; then exec bash "${BASH_SOURCE[0]}" disable; else log "CI off already"; fi ;;
      *) log "nothing wanted (${want:-no $WANT})" ;;
    esac
    ;;
  *)
    echo "usage: ci-runner.sh install | enable | disable | apply | vmm" >&2
    exit 2
    ;;
esac
