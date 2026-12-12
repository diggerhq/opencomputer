#!/usr/bin/env bash
# Build a golden image for oc-ci (work 168), as root. Three ways:
#
#   ci-golden/build.sh <name>                      e.g. noble-2x8-20261211: all of it, by hand, on
#                                                  a computer with CI installed (ci-runner.sh
#                                                  install; CI need not be on yet)
#   ci-golden/build.sh --disk-only <outdir>        steps 1-2 only, anywhere with KVM and the VMM
#                                                  (ci-runner.sh vmm): <outdir>/disk.qcow2 and
#                                                  <outdir>/disk.json. CI builds it so
#                                                  (.github/workflows/ci-golden.yml), and runs
#                                                  --from on it once before it pushes
#   ci-golden/build.sh --from <disk.qcow2> <name>  steps 3-4 only, on the computer, from such a
#                                                  disk (ci-golden-pull.sh, from the release's pin)
#
# Why split there: the installs (step 2) are the slow, network-bound part and
# give the same disk anywhere; the snapshot (step 3) holds the vCPUs' state, so
# it is taken on the computer that restores it and never shipped.
#
# What it does:
#   1. Ubuntu 24.04 (noble) cloud image, SHA256SUMS-checked, converted to qcow2
#      and grown to DISK_GB.
#   2. First boot with a cloud-init seed: user runner (docker group, passwordless
#      sudo, like GitHub's images), Docker CE, actions/runner RUNNER_VERSION in
#      /opt/runner (with its dependencies), the guest agent (oc-ci-guest.py), a
#      static network (172.30.0.2/30 via 172.30.0.1, DNS GUEST_DNS), cloud-init
#      and apt timers off; then it powers off. --disk-only then compacts the
#      disk (qemu-img convert drops the clusters nothing uses; not -c: Cloud
#      Hypervisor v55 reads compressed clusters, but would inflate one on every
#      read of the backing file by every clone, and the second boot writes into
#      it, so the workflow zstd-compresses the file it ships instead) and writes
#      disk.json: the cloud image's sha256, the runner's and Docker's versions,
#      the build's date.
#   3. Second boot without the seed, at the clone path (/run/oc-ci-vm) in clone
#      index 63's network; once the guest agent answers and SETTLE_SEC passed,
#      pause and snapshot. That snapshot is what every clone restores.
#   4. Into $CI_ROOT/golden/<name>/ (golden.json, disk.qcow2, snapshot/), owned
#      by oc-ci, and golden/current pointed at it. `systemctl restart oc-ci`
#      (idle) stages it in RAM. With --from, a disk.json beside the disk is kept
#      in it, and GOLDEN_SOURCE (what the disk was pulled as) is golden.json's
#      "source".
#
# The disk must never be booted again once snapshotted: it is the backing file
# of every clone's overlay, and the snapshot's memory matches it as it is.
#
# Settings (env): CPUS=2 MEMORY_MIB=8192 (the size it serves: 2x8), MAX_CPUS /
# HOTPLUG_MIB (room to resize to larger sizes after restore; unverified, see
# work 168), DISK_GB=40, RUNNER_VERSION, RUNNER_SHA256 (optional),
# GUEST_DNS=168.63.129.16 (Azure's; the clones' rules allow only it, and
# GitHub's hosted runners are Azure VMs, so a --disk-only build there resolves
# with it too), SETTLE_SEC=30, CI_ROOT (ci.env's OC_CI_ROOT, else /data/ci),
# GOLDEN_SOURCE (--from).
set -euo pipefail

usage() { echo "usage: build.sh <name> | --disk-only <outdir> | --from <disk.qcow2> <name>   (name: [a-z0-9._-])" >&2; exit 2; }
MODE=all FROM='' OUT=''
case "${1:-}" in
  --disk-only) MODE=disk OUT="${2:-}" NAME=disk; [[ -n $OUT && $# == 2 ]] || usage ;;
  --from) MODE=from FROM="${2:-}" NAME="${3:-}"; [[ -n $FROM && $# == 3 ]] || usage ;;
  *) NAME="${1:-}"; [[ $# == 1 ]] || usage ;;
esac
[[ "$NAME" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && "$NAME" != *..* && "$NAME" != current ]] || usage
[[ $EUID == 0 ]] || { echo "build.sh: run as root" >&2; exit 2; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CPUS="${CPUS:-2}"
MEMORY_MIB="${MEMORY_MIB:-8192}"
MAX_CPUS="${MAX_CPUS:-}"
HOTPLUG_MIB="${HOTPLUG_MIB:-}"
DISK_GB="${DISK_GB:-40}"
RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"
RUNNER_SHA256="${RUNNER_SHA256:-}"
GUEST_DNS="${GUEST_DNS:-168.63.129.16}"
SETTLE_SEC="${SETTLE_SEC:-30}"
GOLDEN_SOURCE="${GOLDEN_SOURCE:-}"
# oc-ci's root, as ci-vm.sh reads it: /ci on CI's own disk (ci-disk.sh), else /data/ci.
# No ci.env (a --disk-only build on a plain machine) is no setting, not a failure.
CI_ROOT="${CI_ROOT:-$({ sed -n "s/^[[:space:]]*OC_CI_ROOT=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*\$/\1/p" /etc/opencomputer/ci.env 2>/dev/null || true; } | tail -1)}"
CI_ROOT="${CI_ROOT:-/data/ci}"
IMG_BASE=https://cloud-images.ubuntu.com/noble/current
IMG=noble-server-cloudimg-amd64.img
LIBEXEC=/usr/local/libexec/oc-ci
FW=/usr/local/share/oc-ci/CLOUDHV.fd
VIEW=/run/oc-ci-vm
K=63
NS=oc-ci-$K
UNIT=oc-ci-golden-build
GUEST_MAC=52:54:00:c1:00:02

log() { printf '== golden %s: %s\n' "$NAME" "$*"; }
die() { printf 'ERROR: golden %s: %s\n' "$NAME" "$*" >&2; exit 1; }
apt_get() { DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "$@"; }

[[ -x $LIBEXEC/cloud-hypervisor && -f $FW ]] || die "Cloud Hypervisor is not installed (deploy/vm/ci-runner.sh install, or vmm)"
[[ -e /dev/kvm ]] || die "no /dev/kvm"
command -v qemu-img >/dev/null || apt_get qemu-utils
if [[ $MODE == disk ]]; then
  [[ ! -e $OUT/disk.qcow2 ]] || die "$OUT/disk.qcow2 exists"
  install -d -m 0755 "$OUT"
  WORK="$OUT/.build"
else
  [[ ! -e $CI_ROOT/golden/$NAME ]] || die "$CI_ROOT/golden/$NAME exists"
  WORK="$CI_ROOT/golden/.build-$NAME"
fi
if [[ $MODE == from ]]; then
  # Only a plain qcow2: a backing file named in it would be opened by the VMM (backing_files=on).
  info="$(qemu-img info --output=json "$FROM")" || die "$FROM is not a disk image"
  jq -e '.format == "qcow2" and (has("backing-filename") | not)' >/dev/null <<<"$info" || die "$FROM is not a qcow2 without a backing file"
else
  command -v cloud-localds >/dev/null || apt_get cloud-image-utils
fi
rm -rf "$WORK"; install -d -m 0750 "$WORK"
install -d -m 0755 "$VIEW"
cleanup() {
  systemctl stop "$UNIT.service" 2>/dev/null || true
  systemctl reset-failed "$UNIT.service" 2>/dev/null || true
  "$LIBEXEC/oc-ci-vm" net-down "$K" || true
  if [[ $MODE == disk ]]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT

if [[ $MODE == from ]]; then
  log "disk from $FROM"
  cp --sparse=always "$FROM" "$WORK/disk.qcow2"
  if [[ -f ${FROM%.qcow2}.json ]]; then cp "${FROM%.qcow2}.json" "$WORK/disk.json"; fi
else
  log "cloud image"
  curl -fsSL --retry 5 "$IMG_BASE/SHA256SUMS" -o "$WORK/SHA256SUMS"
  curl -fsSL --retry 5 "$IMG_BASE/$IMG" -o "$WORK/$IMG"
  (cd "$WORK" && grep " \*\?$IMG\$" SHA256SUMS | sha256sum -c --status) || die "cloud image sha256 mismatch"
  img_sha="$(sha256sum "$WORK/$IMG" | cut -d' ' -f1)"
  qemu-img convert -O qcow2 "$WORK/$IMG" "$WORK/disk.qcow2"
  qemu-img resize -q "$WORK/disk.qcow2" "${DISK_GB}G"
  rm -f "$WORK/$IMG"

  log "cloud-init seed"
  runner_tgz="actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"
  runner_check=""
  [[ -n $RUNNER_SHA256 ]] && runner_check="echo '$RUNNER_SHA256  /tmp/$runner_tgz' | sha256sum -c"
  guest_b64="$(base64 -w0 "$HERE/oc-ci-guest.py")"
  cat > "$WORK/user-data" <<EOF
#cloud-config
hostname: oc-ci-golden
users:
  - name: runner
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
package_update: true
packages: [ca-certificates, curl, git, jq, unzip, zip, build-essential, python3]
write_files:
  - path: /usr/local/sbin/oc-ci-guest
    permissions: '0755'
    encoding: b64
    content: $guest_b64
  - path: /etc/systemd/system/oc-ci-guest.service
    content: |
      [Unit]
      Description=oc-ci guest agent (vsock 1024)
      [Service]
      ExecStart=/usr/local/sbin/oc-ci-guest
      Restart=always
      [Install]
      WantedBy=multi-user.target
  - path: /usr/local/sbin/oc-ci-golden-install
    permissions: '0755'
    content: |
      #!/bin/bash
      # The golden's installs; any failure fails the build (build.sh looks for the OK line).
      set -euxo pipefail
      dl() { curl -fsSL --retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20 "\$@"; }
      dl https://get.docker.com -o /tmp/get-docker.sh
      for i in 1 2 3; do sh /tmp/get-docker.sh && break; sleep 10; [ "\$i" != 3 ]; done
      usermod -aG docker runner
      dl -o /tmp/$runner_tgz https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/$runner_tgz
      ${runner_check:-true}
      mkdir -p /opt/runner
      tar -xzf /tmp/$runner_tgz -C /opt/runner
      /opt/runner/bin/installdependencies.sh
      chown -R runner:runner /opt/runner
      rm /tmp/$runner_tgz /tmp/get-docker.sh
      systemctl enable oc-ci-guest.service docker.service
      systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service motd-news.timer
      docker --version
      for t in git jq unzip zip make gcc python3 curl; do command -v "\$t"; done
      echo "OC-CI-GOLDEN-DOCKER=\$(docker --version)" > /dev/console
      apt-get clean
      touch /etc/cloud/cloud-init.disabled
      truncate -s0 /etc/machine-id
      cloud-init clean --logs
      # Freed blocks back to the disk where the VMM takes discards: a smaller --disk-only file.
      fstrim -av || true
      sync
      echo OC-CI-GOLDEN-INSTALL-OK > /dev/console
runcmd:
  - [/usr/local/sbin/oc-ci-golden-install]
power_state:
  mode: poweroff
  timeout: 60
EOF
  cat > "$WORK/network-config" <<EOF
version: 2
ethernets:
  eth0:
    match: {macaddress: "$GUEST_MAC"}
    set-name: eth0
    addresses: [172.30.0.2/30]
    routes: [{to: default, via: 172.30.0.1}]
    nameservers: {addresses: [$GUEST_DNS]}
EOF
  printf 'instance-id: %s\nlocal-hostname: oc-ci-golden\n' "$NAME" > "$WORK/meta-data"
  cloud-localds -N "$WORK/network-config" "$WORK/seed.img" "$WORK/user-data" "$WORK/meta-data"
fi

"$LIBEXEC/oc-ci-vm" host-net up
"$LIBEXEC/oc-ci-vm" net-up "$K"

cpus="boot=$CPUS"; [[ -n $MAX_CPUS ]] && cpus+=",max=$MAX_CPUS"
mem="size=${MEMORY_MIB}M"; [[ -n $HOTPLUG_MIB ]] && mem+=",hotplug_size=${HOTPLUG_MIB}M,hotplug_method=virtio-mem"
vm() {
  systemd-run --quiet --unit="$UNIT" --collect -p NetworkNamespacePath="/run/netns/$NS" \
    -p BindPaths="$WORK:$VIEW" -- "$LIBEXEC/cloud-hypervisor" \
    --api-socket "path=$VIEW/api.sock" --firmware "$FW" \
    --cpus "$cpus" --memory "$mem" \
    --disk "path=$VIEW/disk.qcow2,image_type=qcow2,backing_files=on" "$@" \
    --net "tap=tap0,mac=$GUEST_MAC" --vsock "cid=3,socket=$VIEW/vsock.sock" \
    --rng src=/dev/urandom --serial "file=$VIEW/serial.log" --console off
}
wait_gone() {
  local deadline=$((SECONDS + $1))
  while systemctl is-active -q "$UNIT.service"; do
    (( SECONDS < deadline )) || die "the VM did not power off in $1 s (serial log: $WORK/serial.log)"
    sleep 5
  done
}

if [[ $MODE != from ]]; then
  log "first boot (installs; 10-20 min)"
  vm --disk "path=$VIEW/seed.img,image_type=raw,readonly=on"
  wait_gone 2400
  if ! grep -aq OC-CI-GOLDEN-INSTALL-OK "$WORK/serial.log"; then
    # A disk-only build's work directory goes with it: the log is all that is left to read.
    if [[ $MODE == disk ]]; then cp "$WORK/serial.log" "$OUT/serial-install.log" || true; fi
    die "the installs failed; see $( [[ $MODE == disk ]] && echo "$OUT" || echo "$WORK" )/serial-install.log"
  fi
  rm -f "$WORK/seed.img" "$WORK/api.sock" "$WORK/vsock.sock"
  mv "$WORK/serial.log" "$WORK/serial-install.log"
fi

if [[ $MODE == disk ]]; then
  log "compacting the disk"
  qemu-img convert -O qcow2 "$WORK/disk.qcow2" "$WORK/disk.compact.qcow2"
  docker_v="$(sed -n 's/.*OC-CI-GOLDEN-DOCKER=\(.*\)$/\1/p' "$WORK/serial-install.log" | tr -d '\r' | tail -1)"
  jq -n --arg image "$IMG_BASE/$IMG" --arg sha "$img_sha" --arg runner "$RUNNER_VERSION" --arg docker "$docker_v" \
    --argjson disk_gb "$DISK_GB" --arg at "$(date -u +%FT%TZ)" \
    '{ubuntuImage: $image, ubuntuSha256: $sha, runnerVersion: $runner, docker: $docker, diskGB: $disk_gb, builtAt: $at}' \
    > "$OUT/disk.json"
  mv "$WORK/serial-install.log" "$OUT/serial-install.log"
  mv "$WORK/disk.compact.qcow2" "$OUT/disk.qcow2"
  log "done: $OUT/disk.qcow2 ($(du -h --apparent-size "$OUT/disk.qcow2" | cut -f1)), $OUT/disk.json"
  exit 0
fi

log "second boot, to snapshot"
vm
ping_guest() {
  python3 -I - "$WORK/vsock.sock" <<'PY'
import json, socket, sys
s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(sys.argv[1])
s.sendall(b"CONNECT 1024\n"); f = s.makefile("rb")
assert f.readline().startswith(b"OK"); s.sendall(b'{"op":"ping"}\n')
assert json.loads(f.readline())["t"] == "pong"
PY
}
deadline=$((SECONDS + 300))
until ping_guest 2>/dev/null; do (( SECONDS < deadline )) || die "the guest agent did not answer in 300 s"; sleep 3; done
log "guest agent up; settling $SETTLE_SEC s"
sleep "$SETTLE_SEC"
"$LIBEXEC/ch-remote" --api-socket "$WORK/api.sock" pause
install -d -m 0750 "$WORK/snapshot"
"$LIBEXEC/ch-remote" --api-socket "$WORK/api.sock" snapshot "file://$VIEW/snapshot"
systemctl stop "$UNIT.service"
rm -f "$WORK/api.sock" "$WORK/vsock.sock"

hotplug="" source=""
[[ -n $MAX_CPUS && -n $HOTPLUG_MIB ]] && hotplug=", \"hotplug\": {\"maxCpus\": $MAX_CPUS, \"maxMemoryMiB\": $((MEMORY_MIB + HOTPLUG_MIB))}"
# A digest reference (ci-golden-pull.sh's): no character in it needs JSON quoting.
if [[ -n $GOLDEN_SOURCE ]]; then
  [[ $GOLDEN_SOURCE =~ ^[a-z0-9./:@_-]+$ ]] || die "GOLDEN_SOURCE is not a registry reference"
  source=", \"source\": \"$GOLDEN_SOURCE\""
fi
printf '{"name": "%s", "cpus": %d, "memoryMiB": %d%s%s, "createdAt": "%s"}\n' \
  "$NAME" "$CPUS" "$MEMORY_MIB" "$hotplug" "$source" "$(date -u +%FT%TZ)" > "$WORK/golden.json"
chmod 0440 "$WORK/disk.qcow2"
chown -R oc-ci:oc-ci "$WORK"
mv "$WORK" "$CI_ROOT/golden/$NAME"
ln -sfn "$NAME" "$CI_ROOT/golden/current.new" && mv -T "$CI_ROOT/golden/current.new" "$CI_ROOT/golden/current"
chown -h oc-ci:oc-ci "$CI_ROOT/golden/current"
log "done: $CI_ROOT/golden/$NAME is current; restart oc-ci (when idle) to stage it"
