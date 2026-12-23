#!/usr/bin/env bash
# The oc-ci root helper (work 168), installed by ci-runner.sh as
# /usr/local/libexec/oc-ci/oc-ci-vm, root:root 0755. The oc-ci service (user
# oc-ci) reaches it by `sudo -n` through one sudoers line; nothing else of the
# service runs as root.
#
#   oc-ci-vm host-net up|down              the host's rules for every clone (oc-ci-net.service)
#   oc-ci-vm net-up <k>                    clone k's network namespace, veth and tap
#   oc-ci-vm net-down <k>
#   oc-ci-vm start <k> <golden> <mem-mib> <restore-mode>
#                                          restore clone k from the staged golden, in unit oc-ci-vm-<k>
#   oc-ci-vm stop <k>
#   oc-ci-vm reap                          every oc-ci-vm-* unit, oc-ci-* namespace and vh-ci-* link,
#                                          but the golden build's (index 63, ci-golden/build.sh)
#
# Trust: the caller is the service, which a job could one day subvert. So the
# helper takes only a clone index (0-63; 63 is the golden build's), a golden
# name ([a-z0-9._-]), a memory size and a restore mode from a fixed list; it
# reads the CI root and the RAM staging directory from /etc/opencomputer/ci.env
# (root-owned) and never from its caller (sudo resets the environment anyway).
#
# Clone k's network (the guest's address is the same in every clone: it is in
# the golden's memory):
#
#   guest eth0 172.30.0.2/30 ── tap0 172.30.0.1/30 ┐ netns oc-ci-<k>, MASQUERADE out vg0
#                                vg0 10.200.k.2/30 ┘
#                                      │ veth
#                          vh-ci-<k> 10.200.k.1/30   host: FORWARD (OC-CI-FWD), MASQUERADE out
#
# The host's rules (host-net up): a clone reaches the internet and the Azure
# DNS at 168.63.129.16:53, and nothing else: not IMDS (169.254.0.0/16), not the
# rest of the wireserver, not the VNets (10.0.0.0/8, which holds the computers'
# 10.80.0.0/16 and every other clone), not other private ranges, not the host
# itself (INPUT from vh-ci+ dropped).
#
# OC_CI_VM_DRY=1 prints the commands instead of running them (tests; sudo
# strips it, so the service cannot set it), with OC_CI_VM_ENV naming the env file.

set -euo pipefail

DRY="${OC_CI_VM_DRY:-}"
# The service runs sandboxed (ProtectSystem, PrivateTmp: its own mount
# namespace), and sudo keeps that namespace. `ip netns add` bind-mounts the
# namespace under /run/netns; done in the service's namespace, the mount never
# reaches the host's, and systemd (NetworkNamespacePath) finds an empty file:
# "Failed to open network namespace path ...: Invalid argument" (verified on
# Ubuntu 24.04, 2026-12-11). So the helper does all its work in PID 1's.
if [[ -z "$DRY" && "$(readlink /proc/self/ns/mnt)" != "$(readlink /proc/1/ns/mnt)" ]]; then
  exec nsenter -t 1 -m -- "$0" "$@"
fi
ENV_FILE=/etc/opencomputer/ci.env
[[ -n "$DRY" && -n "${OC_CI_VM_ENV:-}" ]] && ENV_FILE="$OC_CI_VM_ENV"
BIN=/usr/local/libexec/oc-ci
VIEW=/run/oc-ci-vm
TAP_MAC=02:00:ac:1e:00:01
# The VMM's own memory beyond the guest's (device state, page tables, buffers).
VMM_OVERHEAD_MIB=768

die() { echo "oc-ci-vm: $*" >&2; exit 2; }
run() { if [[ -n "$DRY" ]]; then echo "$*"; else "$@"; fi; }
# A rule that may exist already: checked, then added (in dry mode, just added).
ensure() {
  local table=$1 how=$2 chain=$3; shift 3
  if [[ -z "$DRY" ]] && iptables -w -t "$table" -C "$chain" "$@" 2>/dev/null; then return 0; fi
  run iptables -w -t "$table" "$how" "$chain" "$@"
}
# A rule that may be gone already.
drop_rule() {
  local table=$1 chain=$2; shift 2
  if [[ -n "$DRY" ]]; then echo "iptables -w -t $table -D $chain $*"; return 0; fi
  while iptables -w -t "$table" -D "$chain" "$@" 2>/dev/null; do :; done
}

# KEY=value from the env file, without sourcing it.
setting() {
  local key=$1 def=$2 v
  v=$(sed -n "s/^[[:space:]]*$key=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*\$/\1/p" "$ENV_FILE" 2>/dev/null | tail -1)
  printf '%s' "${v:-$def}"
}
CI_ROOT=$(setting OC_CI_ROOT /data/ci)
CI_SHM=$(setting OC_CI_SHM /dev/shm/oc-ci)
[[ "$CI_ROOT" == /* && "$CI_ROOT" != *..* ]] || die "OC_CI_ROOT must be an absolute path"
[[ "$CI_SHM" == /* && "$CI_SHM" != *..* ]] || die "OC_CI_SHM must be an absolute path"

index() {
  [[ "${1:-}" =~ ^[0-9]{1,2}$ ]] && (( 10#$1 < 64 )) || die "clone index must be 0-63, not '${1:-}'"
  echo $(( 10#$1 ))
}

host_net() {
  case "${1:-}" in
    up)
      run sysctl -qw net.ipv4.ip_forward=1
      run iptables -w -N OC-CI-FWD 2>/dev/null || true
      run iptables -w -N OC-CI-RET 2>/dev/null || true
      run iptables -w -F OC-CI-FWD
      run iptables -w -F OC-CI-RET
      run iptables -w -A OC-CI-FWD -d 169.254.0.0/16 -j DROP
      run iptables -w -A OC-CI-FWD -d 168.63.129.16 -p udp --dport 53 -j ACCEPT
      run iptables -w -A OC-CI-FWD -d 168.63.129.16 -p tcp --dport 53 -j ACCEPT
      run iptables -w -A OC-CI-FWD -d 168.63.129.16 -j DROP
      local net
      for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 127.0.0.0/8 224.0.0.0/4; do
        run iptables -w -A OC-CI-FWD -d "$net" -j DROP
      done
      run iptables -w -A OC-CI-FWD -o vh-ci+ -j DROP
      run iptables -w -A OC-CI-FWD -j ACCEPT
      run iptables -w -A OC-CI-RET -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
      run iptables -w -A OC-CI-RET -j DROP
      # Last in FORWARD, a clone's packet that nothing above took is dropped,
      # so the moment OC-CI-FWD is being refilled (above) leaks nothing.
      ensure filter -A FORWARD -i vh-ci+ -j DROP
      ensure filter -I FORWARD -i vh-ci+ -j OC-CI-FWD
      ensure filter -I FORWARD -o vh-ci+ -j OC-CI-RET
      ensure filter -I INPUT -i vh-ci+ -j DROP
      ensure nat -A POSTROUTING -s 10.200.0.0/16 ! -o vh-ci+ -j MASQUERADE
      ;;
    down)
      drop_rule filter FORWARD -i vh-ci+ -j OC-CI-FWD
      drop_rule filter FORWARD -o vh-ci+ -j OC-CI-RET
      drop_rule filter FORWARD -i vh-ci+ -j DROP
      drop_rule filter INPUT -i vh-ci+ -j DROP
      drop_rule nat POSTROUTING -s 10.200.0.0/16 ! -o vh-ci+ -j MASQUERADE
      run iptables -w -F OC-CI-FWD 2>/dev/null || true
      run iptables -w -X OC-CI-FWD 2>/dev/null || true
      run iptables -w -F OC-CI-RET 2>/dev/null || true
      run iptables -w -X OC-CI-RET 2>/dev/null || true
      # ip_forward stays: Docker or something else may rely on it now.
      ;;
    *) die "usage: host-net up|down" ;;
  esac
}

net_down() {
  local k=$1
  if [[ -n "$DRY" ]]; then echo "ip netns del oc-ci-$k"; echo "ip link del vh-ci-$k"; return 0; fi
  ip netns del "oc-ci-$k" 2>/dev/null || true
  ip link del "vh-ci-$k" 2>/dev/null || true
}

net_up() {
  local k=$1 ns="oc-ci-$1"
  net_down "$k"
  run ip netns add "$ns"
  run ip link add "vh-ci-$k" type veth peer name vg0 netns "$ns"
  run ip addr add "10.200.$k.1/30" dev "vh-ci-$k"
  run ip link set "vh-ci-$k" up
  run ip -n "$ns" link set lo up
  run ip -n "$ns" addr add "10.200.$k.2/30" dev vg0
  run ip -n "$ns" link set vg0 up
  run ip -n "$ns" route add default via "10.200.$k.1"
  run ip netns exec "$ns" sysctl -qw net.ipv4.ip_forward=1 net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1
  # Single queue, as the golden's one queue pair opens it; owned by oc-ci, so the VMM needs no privilege to open it.
  run ip -n "$ns" tuntap add dev tap0 mode tap user oc-ci vnet_hdr
  # The same MAC in every clone: the guest's ARP cache, restored from the golden, stays right.
  run ip -n "$ns" link set tap0 address "$TAP_MAC"
  run ip -n "$ns" addr add 172.30.0.1/30 dev tap0
  run ip -n "$ns" link set tap0 up
  run ip netns exec "$ns" iptables -w -t nat -A POSTROUTING -s 172.30.0.0/30 -o vg0 -j MASQUERADE
}

stop_vm() {
  local unit="oc-ci-vm-$1.service"
  if [[ -n "$DRY" ]]; then echo "systemctl stop $unit"; return 0; fi
  systemctl stop "$unit" 2>/dev/null || true
  systemctl reset-failed "$unit" 2>/dev/null || true
}

start_vm() {
  local k=$1 golden=$2 mem=$3 mode=$4
  [[ "$golden" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && "$golden" != *..* ]] || die "golden name must be [a-z0-9._-], not '$golden'"
  [[ "$mem" =~ ^[0-9]{3,6}$ ]] && (( mem >= 512 && mem <= 131072 )) || die "memory must be 512-131072 MiB, not '$mem'"
  case "$mode" in ondemand|ondemand_no_background_fetch_pages|copy|copyonwrite) ;; *) die "restore mode '$mode' is not one of ondemand, ondemand_no_background_fetch_pages, copy, copyonwrite" ;; esac
  local snap="$CI_SHM/$golden" dir="$CI_ROOT/clones/$k"
  if [[ -z "$DRY" ]]; then
    [[ -f "$snap/config.json" ]] || die "golden $golden is not staged in $CI_SHM"
    [[ -d "$dir" && ! -L "$dir" ]] || die "clone directory $dir is missing"
    [[ -e "/run/netns/oc-ci-$k" ]] || die "network namespace oc-ci-$k is missing (net-up first)"
    systemctl is-active -q "oc-ci-vm-$k.service" && die "clone $k is running already"
  fi
  run systemd-run --quiet --unit="oc-ci-vm-$k" --slice=ci.slice --collect \
    -p User=oc-ci -p Group=oc-ci -p SupplementaryGroups=kvm \
    -p AmbientCapabilities=CAP_NET_ADMIN -p CapabilityBoundingSet=CAP_NET_ADMIN \
    -p NetworkNamespacePath="/run/netns/oc-ci-$k" \
    -p BindPaths="$dir:$VIEW" \
    -p MemoryMax="$(( mem + VMM_OVERHEAD_MIB ))M" -p MemorySwapMax=0 \
    -p ProtectSystem=strict -p ReadWritePaths="$VIEW" -p ProtectHome=yes -p PrivateTmp=yes \
    -p KillMode=mixed -p TimeoutStopSec=10 \
    -- "$BIN/cloud-hypervisor" --api-socket "path=$VIEW/api.sock" \
    --restore "source_url=file://$snap,memory_restore_mode=$mode,resume=true"
}

reap() {
  local u k
  if [[ -n "$DRY" ]]; then echo "reap"; return 0; fi
  for u in $(systemctl list-units --all --plain --no-legend --no-pager --type=service 'oc-ci-vm-*' | awk '{print $1}'); do
    systemctl stop "$u" 2>/dev/null || true
    systemctl reset-failed "$u" 2>/dev/null || true
  done
  for k in $(ip netns list | sed -n 's/^oc-ci-\([0-9]\{1,2\}\)\b.*/\1/p'); do
    (( k == 63 )) || ip netns del "oc-ci-$k" 2>/dev/null || true
  done
  for u in $(ip -o link show | sed -n 's/^[0-9]*: \(vh-ci-[0-9]\{1,2\}\)[@:].*/\1/p'); do
    [[ $u == vh-ci-63 ]] || ip link del "$u" 2>/dev/null || true
  done
}

# The index is checked before anything runs (an assignment, so a bad one exits here).
case "${1:-}" in
  net-up|net-down|start|stop) K=$(index "${2:-}") ;;
esac
case "${1:-}" in
  host-net) host_net "${2:-}" ;;
  net-up) net_up "$K" ;;
  net-down) net_down "$K" ;;
  start) (( $# == 5 )) || die "usage: start <k> <golden> <mem-mib> <restore-mode>"; start_vm "$K" "$3" "$4" "$5" ;;
  stop) stop_vm "$K" ;;
  reap) reap ;;
  *) die "usage: oc-ci-vm host-net up|down | net-up <k> | net-down <k> | start <k> <golden> <mem-mib> <mode> | stop <k> | reap" ;;
esac
