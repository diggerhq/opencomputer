#!/usr/bin/env bash
# Build a golden image for oc-ci (work 168), as root. Four ways:
#
#   ci-golden/build.sh <name>                      e.g. noble-2x8-20261211: all of it, by hand, on
#                                                  a computer with CI installed (ci-runner.sh
#                                                  install; CI need not be on yet)
#   ci-golden/build.sh --base <outdir>             steps 1-2 only, anywhere with KVM and the VMM
#                                                  (ci-runner.sh vmm): the base disk,
#                                                  <outdir>/disk.qcow2 and <outdir>/disk.json
#   ci-golden/build.sh --layer <base.qcow2> <outdir>
#                                                  step 3 only, on such a base: <outdir>/disk.qcow2,
#                                                  a qcow2 overlay whose backing file is
#                                                  base.qcow2 beside it (<outdir>/base.qcow2, a
#                                                  hard link to <base.qcow2> or a copy), and
#                                                  <outdir>/disk.json
#   ci-golden/build.sh --from <disk.qcow2> <name>  steps 4-5 only, on the computer, from such a
#                                                  disk (ci-golden-pull.sh, from the release's
#                                                  pin), which it moves into the golden, with the
#                                                  base.qcow2 beside it when it has one
#
# CI (.github/workflows/ci-golden.yml) builds the base when base/ changed
# (tagged by base/'s tree), the layer on it whenever ci-golden/ changed, and
# runs --from on the layer once before it pushes it.
#
# Why split there: the base (step 2) is the slow (~50 min), network-bound part:
# GitHub's runner image, which changes weekly and only with base/. Ours (step
# 3: the Actions runner, the guest agent) is minutes on it, and ships as an
# overlay of a few hundred MB that computers put on the base they keep. The
# snapshot (step 4) holds the vCPUs' state, so it is taken on the computer that
# restores it and never shipped.
#
# What it does:
#   1. Ubuntu 24.04 (noble) cloud image, SHA256SUMS-checked, converted to qcow2
#      and grown to DISK_GB.
#   2. The base: two install boots with a cloud-init seed (base/seed.sh; a
#      static network: 172.30.0.2/30 via 172.30.0.1, DNS GUEST_DNS): GitHub's
#      ubuntu-24.04 hosted runner image from actions/runner-images
#      RUNNER_IMAGES_TAG (base/runner-images.sh: its Packer template's scripts in
#      its order; the second boot is the template's reboot), then user runner
#      (uid 1001, docker group, passwordless sudo, as on GitHub's runners); it
#      powers off. The guest's fstrim punches the freed clusters out of the
#      qcow2 (Cloud Hypervisor v55 does, for discard), so --base keeps the file
#      as it is (not qemu-img convert, a second copy of ~60 GB; not -c: the VMM
#      reads compressed clusters, but would inflate one on every read of the
#      backing file by every clone, so the workflow zstd-compresses what it
#      ships) and writes disk.json: the cloud image's sha256, the runner-images
#      release, Docker's version, whether the image's tests passed, the disk's
#      sizes, the build's date.
#   3. The layer: one boot with the layer's seed (layer.sh): actions/runner
#      RUNNER_VERSION in /opt/runner, the guest agent (oc-ci-guest.py),
#      cloud-init and apt timers off; it powers off. --layer boots an overlay of
#      the base, so the base is never written; disk.json is the base's with the
#      layer's: BASE_REF (the base's registry digest) as "base", the runner's
#      version, the overlay's sizes. <name> runs it on its own disk.
#   4. Second boot without the seed, at the clone path (/run/oc-ci-vm) in clone
#      index 63's network; once the guest agent answers and SETTLE_SEC passed,
#      pause and snapshot. That snapshot is what every clone restores.
#   5. Into $CI_ROOT/golden/<name>/ (golden.json, disk.qcow2, base.qcow2 when
#      the disk is an overlay, snapshot/), owned by oc-ci, and golden/current
#      pointed at it. `systemctl restart oc-ci` (idle) stages it in RAM. With
#      --from, a disk.json beside the disk is kept in it, and GOLDEN_SOURCE
#      (what the disk was pulled as) is golden.json's "source".
#
# The disk (and its base) must never be booted again once snapshotted: it is
# the backing file of every clone's overlay, and the snapshot's memory matches
# it as it is. A clone's chain is clone -> disk.qcow2 -> base.qcow2; Cloud
# Hypervisor (backing_files=on) opens up to 10 deep and resolves a relative
# backing file from the image's own directory, as qemu-img does.
#
# Settings (env): CPUS=2 MEMORY_MIB=8192 (the size it serves: 2x8), MAX_CPUS /
# HOTPLUG_MIB (room to resize to larger sizes after restore: 4x16 verified,
# 8x32 not; see work 168), base/base.env's RUNNER_IMAGES_TAG /
# RUNNER_IMAGES_COMMIT (both: a tag can move) and DISK_GB (the guest's; ~60
# used), INSTALL_TIMEOUT_SEC=18000, RUNNER_VERSION, RUNNER_SHA256 (optional),
# GUEST_DNS=168.63.129.16 (Azure's; the clones' rules allow only it, and
# GitHub's hosted runners are Azure VMs, so a build there resolves with it
# too), SETTLE_SEC=30, CI_ROOT (ci.env's OC_CI_ROOT, else /data/ci),
# GOLDEN_SOURCE (--from), BASE_REF (--layer), CONSOLE_STREAM=1 (the install
# boots' console on stderr as it is written, without escapes: a CI job's live
# log).
set -euo pipefail

usage() { echo "usage: build.sh <name> | --base <outdir> | --layer <base.qcow2> <outdir> | --from <disk.qcow2> <name>   (name: [a-z0-9._-])" >&2; exit 2; }
MODE=all FROM='' OUT='' BASE=''
case "${1:-}" in
  --base) MODE=base OUT="${2:-}" NAME=base; [[ -n $OUT && $# == 2 ]] || usage ;;
  --layer) MODE=layer BASE="${2:-}" OUT="${3:-}" NAME=layer; [[ -n $BASE && -n $OUT && $# == 3 ]] || usage ;;
  --from) MODE=from FROM="${2:-}" NAME="${3:-}"; [[ -n $FROM && $# == 3 ]] || usage ;;
  *) NAME="${1:-}"; [[ $# == 1 ]] || usage ;;
esac
[[ "$NAME" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && "$NAME" != *..* && "$NAME" != current ]] || usage
[[ $EUID == 0 ]] || { echo "build.sh: run as root" >&2; exit 2; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The base's pins (KEY=value lines; the environment wins).
pin() { sed -n "s/^$1=//p" "$HERE/base/base.env" | tail -1; }
CPUS="${CPUS:-2}"
MEMORY_MIB="${MEMORY_MIB:-8192}"
MAX_CPUS="${MAX_CPUS:-}"
HOTPLUG_MIB="${HOTPLUG_MIB:-}"
DISK_GB="${DISK_GB:-$(pin DISK_GB)}"
RUNNER_IMAGES_TAG="${RUNNER_IMAGES_TAG:-$(pin RUNNER_IMAGES_TAG)}"
RUNNER_IMAGES_COMMIT="${RUNNER_IMAGES_COMMIT:-$(pin RUNNER_IMAGES_COMMIT)}"
INSTALL_TIMEOUT_SEC="${INSTALL_TIMEOUT_SEC:-18000}"
RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"
RUNNER_SHA256="${RUNNER_SHA256:-}"
GUEST_DNS="${GUEST_DNS:-168.63.129.16}"
SETTLE_SEC="${SETTLE_SEC:-30}"
CONSOLE_STREAM="${CONSOLE_STREAM:-0}"
GOLDEN_SOURCE="${GOLDEN_SOURCE:-}"
BASE_REF="${BASE_REF:-}"
# oc-ci's root, as ci-vm.sh reads it: /ci on CI's own disk (ci-disk.sh), else /data/ci.
# No ci.env (a --base or --layer build on a plain machine) is no setting, not a failure.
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
if [[ $MODE == base || $MODE == layer ]]; then
  [[ ! -e $OUT/disk.qcow2 ]] || die "$OUT/disk.qcow2 exists"
  install -d -m 0755 "$OUT"
  WORK="$OUT/.build"
else
  [[ ! -e $CI_ROOT/golden/$NAME ]] || die "$CI_ROOT/golden/$NAME exists"
  WORK="$CI_ROOT/golden/.build-$NAME"
fi
# A qcow2 with no backing file, or (a layer) one whose backing file is exactly base.qcow2 beside
# it, itself with none: the VMM opens whatever backing file a disk names (backing_files=on).
plain_qcow2() { qemu-img info --output=json "$1" 2>/dev/null | jq -e '.format == "qcow2" and (has("backing-filename") | not)' >/dev/null; }
LAYERED=''
if [[ $MODE == from ]]; then
  info="$(qemu-img info --output=json "$FROM")" || die "$FROM is not a disk image"
  backing="$(jq -r '.["backing-filename"] // empty' <<<"$info")"
  jq -e '.format == "qcow2"' >/dev/null <<<"$info" || die "$FROM is not a qcow2"
  if [[ -n $backing ]]; then
    [[ $backing == base.qcow2 && "$(jq -r '.["backing-filename-format"] // empty' <<<"$info")" == qcow2 ]] \
      || die "$FROM's backing file is not base.qcow2 (qcow2) beside it: '$backing'"
    plain_qcow2 "$(dirname "$FROM")/base.qcow2" || die "$(dirname "$FROM")/base.qcow2 is not a qcow2 without a backing file"
    LAYERED=1
  fi
else
  command -v cloud-localds >/dev/null || apt_get cloud-image-utils
fi
if [[ $MODE == layer ]]; then plain_qcow2 "$BASE" || die "$BASE is not a qcow2 without a backing file"; fi
rm -rf "$WORK"; install -d -m 0750 "$WORK"
install -d -m 0755 "$VIEW"
cleanup() {
  systemctl stop "$UNIT.service" 2>/dev/null || true
  systemctl reset-failed "$UNIT.service" 2>/dev/null || true
  "$LIBEXEC/oc-ci-vm" net-down "$K" || true
  if [[ $MODE == base || $MODE == layer ]]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT

# A seed image of user-data (stdin) and the build's network.
seed() {
  cat > "$WORK/user-data"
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
  printf 'instance-id: %s-%s\nlocal-hostname: oc-ci-golden\n' "$NAME" "$1" > "$WORK/meta-data"
  rm -f "$WORK/seed.img"
  cloud-localds -N "$WORK/network-config" "$WORK/seed.img" "$WORK/user-data" "$WORK/meta-data"
}
# The layer's seed: layer.sh, the guest agent and their services; cloud-init runs only
# what writes them and starts the layer, so it changes nothing else of the base
# (no default user, no apt sources, no host keys).
layer_seed() {
  [[ $RUNNER_VERSION =~ ^[0-9.]+$ && $RUNNER_SHA256 =~ ^([0-9a-f]{64})?$ ]] || die "RUNNER_VERSION or RUNNER_SHA256 is malformed"
  local settings; settings="$(printf 'RUNNER_VERSION=%s\nRUNNER_SHA256=%s\n' "$RUNNER_VERSION" "$RUNNER_SHA256" | base64 -w0)"
  seed layer <<EOF
#cloud-config
cloud_init_modules: [write_files, set_hostname, update_hostname]
cloud_config_modules: [runcmd]
cloud_final_modules: [scripts_user]
hostname: oc-ci-golden
write_files:
  - path: /etc/oc-ci-golden.env
    encoding: b64
    content: $settings
  - path: /usr/local/sbin/oc-ci-golden-layer
    permissions: '0755'
    encoding: b64
    content: $(base64 -w0 "$HERE/layer.sh")
  - path: /usr/local/sbin/oc-ci-guest
    permissions: '0755'
    encoding: b64
    content: $(base64 -w0 "$HERE/oc-ci-guest.py")
  - path: /etc/systemd/system/oc-ci-guest.service
    content: |
      [Unit]
      Description=oc-ci guest agent (vsock 1024)
      [Service]
      ExecStart=/usr/local/sbin/oc-ci-guest
      Restart=always
      [Install]
      WantedBy=multi-user.target
  - path: /etc/systemd/system/oc-ci-golden-layer.service
    content: |
      [Unit]
      Description=oc-ci golden: our layer
      Wants=network-online.target
      After=network-online.target cloud-final.service
      [Service]
      Type=oneshot
      ExecStart=/usr/local/sbin/oc-ci-golden-layer
      ExecStopPost=/usr/bin/systemctl poweroff --no-block
      TimeoutStartSec=infinity
runcmd:
  # After cloud-init (the unit's order); it powers off either way, and build.sh reads the console.
  - [systemctl, start, --no-block, oc-ci-golden-layer.service]
EOF
}

case $MODE in
  from)
    # Moved, not copied: the disk is ~60 GB, and a pull has room for it once (a base: a hard link).
    log "disk from $FROM${LAYERED:+ on its base.qcow2}"
    mv "$FROM" "$WORK/disk.qcow2"
    if [[ -n $LAYERED ]]; then mv "$(dirname "$FROM")/base.qcow2" "$WORK/base.qcow2"; fi
    if [[ -f ${FROM%.qcow2}.json ]]; then cp "${FROM%.qcow2}.json" "$WORK/disk.json"; fi
    ;;
  layer)
    log "an overlay of $BASE"
    ln "$BASE" "$WORK/base.qcow2" 2>/dev/null || cp --reflink=auto "$BASE" "$WORK/base.qcow2"
    (cd "$WORK" && qemu-img create -q -f qcow2 -F qcow2 -b base.qcow2 disk.qcow2)
    layer_seed
    ;;
  *)
    log "cloud image"
    curl -fsSL --retry 5 "$IMG_BASE/SHA256SUMS" -o "$WORK/SHA256SUMS"
    curl -fsSL --retry 5 "$IMG_BASE/$IMG" -o "$WORK/$IMG"
    (cd "$WORK" && grep " \*\?$IMG\$" SHA256SUMS | sha256sum -c --status) || die "cloud image sha256 mismatch"
    img_sha="$(sha256sum "$WORK/$IMG" | cut -d' ' -f1)"
    [[ $DISK_GB =~ ^[0-9]+$ ]] || die "DISK_GB is not a number"
    qemu-img convert -O qcow2 "$WORK/$IMG" "$WORK/disk.qcow2"
    qemu-img resize -q "$WORK/disk.qcow2" "${DISK_GB}G"
    rm -f "$WORK/$IMG"
    [[ $RUNNER_IMAGES_TAG =~ ^ubuntu24/[0-9.]+$ && $RUNNER_IMAGES_COMMIT =~ ^[0-9a-f]{40}$ ]] \
      || die "RUNNER_IMAGES_TAG is not ubuntu24/<version>, or RUNNER_IMAGES_COMMIT not a commit"
    RUNNER_IMAGES_TAG="$RUNNER_IMAGES_TAG" RUNNER_IMAGES_COMMIT="$RUNNER_IMAGES_COMMIT" "$HERE/base/seed.sh" | seed base
    ;;
esac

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
    # A --base or --layer build's work directory goes with it: the log is all that is left to read.
    if [[ -n $OUT ]]; then cp "$WORK/serial-install.log" "$OUT/serial-install.log" || true; fi
    die "the installs failed; see ${OUT:-$WORK}/serial-install.log"
  fi
}
if [[ $MODE == base || $MODE == all ]]; then
  log "first install boot (runner-images $RUNNER_IMAGES_TAG; ~40 min)"
  install_boot OC-CI-GOLDEN-PHASE1-OK
  log "second install boot (the template's reboot)"
  # Phase 2 says so at once (a unit that did not start would leave the VM up for hours).
  install_boot OC-CI-GOLDEN-BASE-OK OC-CI-GOLDEN-PHASE2 900
fi
if [[ $MODE == all ]]; then layer_seed; fi
if [[ $MODE == layer || $MODE == all ]]; then
  log "layer boot (actions/runner $RUNNER_VERSION, the guest agent)"
  # layer.sh's first step line within 15 min (its unit started).
  install_boot OC-CI-GOLDEN-LAYER-OK 'OC-CI-GOLDEN [0-9]' 900
fi
rm -f "$WORK/seed.img"

# The sizes of a qcow2: its file's and what it holds.
sizes() { jq -n --argjson bytes "$(stat -c %s "$1")" --argjson alloc "$(du -B1 "$1" | cut -f1)" '{diskBytes: $bytes, diskAllocatedBytes: $alloc}'; }
console() { sed -n "s/.*$1=\(.*\)\$/\1/p" "$WORK/serial-install.log" | tr -d '\r' | tail -1; }
if [[ $MODE == base ]]; then
  jq -n --arg image "$IMG_BASE/$IMG" --arg sha "$img_sha" --arg tag "$RUNNER_IMAGES_TAG" --arg commit "$RUNNER_IMAGES_COMMIT" \
    --arg docker "$(console OC-CI-GOLDEN-DOCKER)" --arg tests "$(console OC-CI-GOLDEN-TESTS)" \
    --argjson disk_gb "$DISK_GB" --argjson sizes "$(sizes "$WORK/disk.qcow2")" --arg at "$(date -u +%FT%TZ)" \
    '{ubuntuImage: $image, ubuntuSha256: $sha, runnerImages: {tag: $tag, commit: $commit},
      docker: $docker, tests: $tests, diskGB: $disk_gb} + $sizes + {builtAt: $at}' > "$OUT/disk.json"
fi
if [[ $MODE == layer ]]; then
  # The base's disk.json (beside it, when there is one) with the layer's on top; "base" names the base.
  base_json="${BASE%.qcow2}.json"; [[ -f $base_json ]] || base_json=/dev/null
  [[ -z $BASE_REF || $BASE_REF =~ ^[a-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]] || die "BASE_REF is not a digest reference"
  jq -s --arg ref "$BASE_REF" --arg runner "$(console OC-CI-GOLDEN-RUNNER)" --argjson sizes "$(sizes "$WORK/disk.qcow2")" \
    --argjson base_sizes "$(sizes "$WORK/base.qcow2")" --arg at "$(date -u +%FT%TZ)" \
    '(.[0] // {}) as $b | ($b | del(.diskBytes, .diskAllocatedBytes, .builtAt))
      + {base: ({ref: $ref, builtAt: $b.builtAt} + $base_sizes), runnerVersion: $runner} + $sizes + {builtAt: $at}' \
    "$base_json" > "$OUT/disk.json"
  mv "$WORK/base.qcow2" "$OUT/base.qcow2"
fi
if [[ $MODE == base || $MODE == layer ]]; then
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
if [[ -f $WORK/base.qcow2 ]]; then chmod 0440 "$WORK/base.qcow2"; fi
chown -R oc-ci:oc-ci "$WORK"
mv "$WORK" "$CI_ROOT/golden/$NAME"
ln -sfn "$NAME" "$CI_ROOT/golden/current.new" && mv -T "$CI_ROOT/golden/current.new" "$CI_ROOT/golden/current"
chown -h oc-ci:oc-ci "$CI_ROOT/golden/current"
log "done: $CI_ROOT/golden/$NAME is current; restart oc-ci (when idle) to stage it"
