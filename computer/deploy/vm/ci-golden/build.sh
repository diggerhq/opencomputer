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
#                                                  disk (ci-golden-pull.sh, from the release's
#                                                  pin), which it moves into the golden
#
# Why split there: the installs (step 2) are the slow (~50 min), network-bound
# part and give the same disk anywhere; the snapshot (step 3) holds the vCPUs'
# state, so it is taken on the computer that restores it and never shipped.
#
# What it does:
#   1. Ubuntu 24.04 (noble) cloud image, SHA256SUMS-checked, converted to qcow2
#      and grown to DISK_GB.
#   2. Two install boots with a cloud-init seed (a static network: 172.30.0.2/30
#      via 172.30.0.1, DNS GUEST_DNS): GitHub's ubuntu-24.04 hosted runner image
#      from actions/runner-images RUNNER_IMAGES_TAG (runner-images.sh: its Packer
#      template's scripts in its order; the second boot is the template's
#      reboot), then user runner (uid 1001, docker group, passwordless sudo, as
#      on GitHub's runners), actions/runner RUNNER_VERSION in /opt/runner, the
#      guest agent (oc-ci-guest.py), cloud-init and apt timers off; it powers off.
#      The guest's fstrim punches the freed clusters out of the qcow2 (Cloud
#      Hypervisor v55 does, for discard), so --disk-only keeps the file as it is
#      (not qemu-img convert, a second copy of ~60 GB; not -c: the VMM reads
#      compressed clusters, but would inflate one on every read of the backing
#      file by every clone, so the workflow zstd-compresses what it ships) and
#      writes disk.json: the cloud image's sha256, the runner-images release, the
#      runner's and Docker's versions, whether the image's tests passed, the
#      disk's sizes, the build's date.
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
# HOTPLUG_MIB (room to resize to larger sizes after restore: 4x16 verified,
# 8x32 not; see work 168), DISK_GB=100 (the guest's; ~60 used),
# RUNNER_IMAGES_TAG / RUNNER_IMAGES_COMMIT (both: a tag can move),
# INSTALL_TIMEOUT_SEC=18000, RUNNER_VERSION, RUNNER_SHA256 (optional),
# GUEST_DNS=168.63.129.16 (Azure's; the clones' rules allow only it, and
# GitHub's hosted runners are Azure VMs, so a --disk-only build there resolves
# with it too), SETTLE_SEC=30, CI_ROOT (ci.env's OC_CI_ROOT, else /data/ci),
# GOLDEN_SOURCE (--from), CONSOLE_STREAM=1 (the install boots' console on
# stderr as it is written, without escapes: a CI job's live log).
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
DISK_GB="${DISK_GB:-100}"
RUNNER_IMAGES_TAG="${RUNNER_IMAGES_TAG:-ubuntu24/20261129.29}"
RUNNER_IMAGES_COMMIT="${RUNNER_IMAGES_COMMIT:-869a8c5bac4db14fb1aa56a3a3aa28db5b23e253}"
INSTALL_TIMEOUT_SEC="${INSTALL_TIMEOUT_SEC:-18000}"
RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"
RUNNER_SHA256="${RUNNER_SHA256:-}"
GUEST_DNS="${GUEST_DNS:-168.63.129.16}"
SETTLE_SEC="${SETTLE_SEC:-30}"
CONSOLE_STREAM="${CONSOLE_STREAM:-0}"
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
  # Moved, not copied: the disk is ~60 GB, and a pull has room for it once.
  log "disk from $FROM"
  mv "$FROM" "$WORK/disk.qcow2"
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
  [[ $RUNNER_VERSION =~ ^[0-9.]+$ && $RUNNER_SHA256 =~ ^([0-9a-f]{64})?$ ]] || die "RUNNER_VERSION or RUNNER_SHA256 is malformed"
  [[ $RUNNER_IMAGES_TAG =~ ^ubuntu24/[0-9.]+$ && $RUNNER_IMAGES_COMMIT =~ ^[0-9a-f]{40}$ ]] \
    || die "RUNNER_IMAGES_TAG is not ubuntu24/<version>, or RUNNER_IMAGES_COMMIT not a commit"
  b64() { base64 -w0 "$HERE/$1"; }
  settings="$(printf 'RUNNER_IMAGES_TAG=%s\nRUNNER_IMAGES_COMMIT=%s\nRUNNER_VERSION=%s\nRUNNER_SHA256=%s\n' \
    "$RUNNER_IMAGES_TAG" "$RUNNER_IMAGES_COMMIT" "$RUNNER_VERSION" "$RUNNER_SHA256" | base64 -w0)"
  # User packer is the build user runner-images.sh runs the scripts as (and removes).
  cat > "$WORK/user-data" <<EOF
#cloud-config
hostname: oc-ci-golden
users:
  - name: packer
    uid: 1000
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: true
package_update: true
packages: [ca-certificates, curl, git]
write_files:
  - path: /etc/oc-ci-golden.env
    encoding: b64
    content: $settings
  - path: /usr/local/sbin/oc-ci-golden-install
    permissions: '0755'
    encoding: b64
    content: $(b64 runner-images.sh)
  - path: /usr/local/sbin/oc-ci-guest
    permissions: '0755'
    encoding: b64
    content: $(b64 oc-ci-guest.py)
  - path: /etc/systemd/system/oc-ci-guest.service
    content: |
      [Unit]
      Description=oc-ci guest agent (vsock 1024)
      [Service]
      ExecStart=/usr/local/sbin/oc-ci-guest
      Restart=always
      [Install]
      WantedBy=multi-user.target
  - path: /etc/systemd/system/oc-ci-golden-install.service
    content: |
      [Unit]
      Description=oc-ci golden: the installs after runner-images' reboot
      # After cloud-init's last stage, which is after multi-user.target: without
      # DefaultDependencies=no, multi-user.target (which wants this) would also be
      # after this, a cycle systemd breaks by dropping this unit's start.
      DefaultDependencies=no
      Wants=network-online.target
      After=network-online.target cloud-final.service
      Conflicts=shutdown.target
      Before=shutdown.target
      [Service]
      Type=oneshot
      ExecStart=/usr/local/sbin/oc-ci-golden-install 2
      ExecStopPost=/usr/bin/systemctl poweroff --no-block
      TimeoutStartSec=infinity
      [Install]
      WantedBy=multi-user.target
runcmd:
  # Powers off either way; build.sh reads the console for how it went.
  - [sh, -c, '/usr/local/sbin/oc-ci-golden-install 1 || true']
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
# wait_gone <s> [<marker> <s>]: until the VM is off, at most <s>; and, given a marker, at most
# the second <s> for it on the console (a boot whose installs never start).
wait_gone() {
  local deadline=$((SECONDS + $1)) marker=${2:-} by=$((SECONDS + ${3:-0}))
  while systemctl is-active -q "$UNIT.service"; do
    (( SECONDS < deadline )) || { echo "ERROR: golden $NAME: the VM did not power off in $1 s" >&2; return 1; }
    if [[ -n $marker ]] && (( SECONDS >= by )) && ! grep -aq "$marker" "$WORK/serial.log" 2>/dev/null; then
      echo "ERROR: golden $NAME: no $marker on the console in $3 s" >&2; return 1
    fi
    sleep 5
  done
}

# install_boot <ok> [<started> <s>]: the VM with the seed, until it powers off; its console
# appended to serial-install.log.
install_boot() {
  local ok=$1 started=${2:-} within=${3:-0} stream=''
  vm --disk "path=$VIEW/seed.img,image_type=raw,readonly=on"
  if [[ $CONSOLE_STREAM == 1 ]]; then
    { tail -n +1 -F "$WORK/serial.log" 2>/dev/null & echo $! > "$WORK/stream.pid"; wait; } \
      | sed -u -E $'s/\x1b\\[[0-9;?]*[A-Za-z]//g; s/\r//g' >&2 &
    stream=$!
  fi
  wait_gone "$INSTALL_TIMEOUT_SEC" "$started" "$within" || systemctl stop "$UNIT.service"
  # Stops the tail once what was written is out; sed ends with it.
  if [[ -n $stream ]]; then
    sleep 2; kill "$(cat "$WORK/stream.pid" 2>/dev/null)" 2>/dev/null || true; wait "$stream" 2>/dev/null || true
    rm -f "$WORK/stream.pid"
  fi
  cat "$WORK/serial.log" >> "$WORK/serial-install.log"
  rm -f "$WORK/serial.log" "$WORK/api.sock" "$WORK/vsock.sock"
  if ! grep -aq "$ok" "$WORK/serial-install.log"; then
    # A disk-only build's work directory goes with it: the log is all that is left to read.
    if [[ $MODE == disk ]]; then cp "$WORK/serial-install.log" "$OUT/serial-install.log" || true; fi
    die "the installs failed; see $( [[ $MODE == disk ]] && echo "$OUT" || echo "$WORK" )/serial-install.log"
  fi
}
if [[ $MODE != from ]]; then
  log "first install boot (runner-images $RUNNER_IMAGES_TAG; ~40 min)"
  install_boot OC-CI-GOLDEN-PHASE1-OK
  log "second install boot (the template's reboot)"
  # Phase 2 says so at once (a unit that did not start would leave the VM up for hours).
  install_boot OC-CI-GOLDEN-INSTALL-OK OC-CI-GOLDEN-PHASE2 900
  rm -f "$WORK/seed.img"
fi

if [[ $MODE == disk ]]; then
  console() { sed -n "s/.*$1=\(.*\)\$/\1/p" "$WORK/serial-install.log" | tr -d '\r' | tail -1; }
  jq -n --arg image "$IMG_BASE/$IMG" --arg sha "$img_sha" --arg tag "$RUNNER_IMAGES_TAG" --arg commit "$RUNNER_IMAGES_COMMIT" \
    --arg runner "$RUNNER_VERSION" --arg docker "$(console OC-CI-GOLDEN-DOCKER)" --arg tests "$(console OC-CI-GOLDEN-TESTS)" \
    --argjson disk_gb "$DISK_GB" --argjson bytes "$(stat -c %s "$WORK/disk.qcow2")" \
    --argjson alloc "$(du -B1 "$WORK/disk.qcow2" | cut -f1)" --arg at "$(date -u +%FT%TZ)" \
    '{ubuntuImage: $image, ubuntuSha256: $sha, runnerImages: {tag: $tag, commit: $commit}, runnerVersion: $runner,
      docker: $docker, tests: $tests, diskGB: $disk_gb, diskBytes: $bytes, diskAllocatedBytes: $alloc, builtAt: $at}' \
    > "$OUT/disk.json"
  mv "$WORK/serial-install.log" "$OUT/serial-install.log"
  mv "$WORK/disk.qcow2" "$OUT/disk.qcow2"
  log "done: $OUT/disk.qcow2 ($(du -h "$OUT/disk.qcow2" | cut -f1) allocated), $OUT/disk.json"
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
