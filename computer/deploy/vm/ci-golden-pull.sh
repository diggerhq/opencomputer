#!/usr/bin/env bash
# CI's golden from the release (work 168 PR 7): the disk main's CI built
# (.github/workflows/ci-golden.yml, ci-golden/build.sh --disk-only), pulled by
# the digest the release pins, and snapshotted here (build.sh --from), so
# turning CI on needs no golden built by hand.
#
#   ci-golden-pull.sh      as root, by oc-ci-golden.service: ci-runner.sh starts it (no wait)
#                          on install and enable while CI is on, and oc-ci-golden.timer
#                          every 30 minutes (a pull that failed, a restart that waited)
#
# Each run, with CI on (/etc/opencomputer/ci.enabled), else nothing:
#   1. The pin: deploy/ci-golden.pin of this release, one line
#      ghcr.io/diggerhq/oc-ci-golden@sha256:<digest>, written by the release
#      pipeline with deploy/ci-golden-pin.sh. No pin (a release from before it,
#      or one cut while main's disk was not built yet) leaves the golden as it
#      is: the hand-built path (build.sh <name>) keeps working. So does
#      OC_CI_GOLDEN_PULL=off in ci.env.
#   2. golden/current already from that digest (its golden.json's "source"):
#      nothing to pull. Else golden/ghcr-<digest, 12> when an earlier run built
#      it, else: the manifest by digest, anonymously (the package is public;
#      a pull token as image-pin.sh gets one), its sha256 checked against the
#      digest; its layers (disk.json, then the disk's zstd parts,
#      disk.qcow2.zst.000, ...) each checked against the manifest's sha256 and
#      size; the parts joined and decompressed (~60 GB), then build.sh --from
#      boots it once and snapshots it into golden/ghcr-<digest, 12>, which
#      becomes golden/current. Needs room in CI's root for the parts, the disk
#      and its snapshot (disk.json's sizes) and 10 GiB, and at least
#      PULL_MIN_FREE_GIB=140 (the pull's ~80 GB, and jobs' overlays beside it). The
#      snapshot's vCPUs and memory are 2x8 with room to grow to MAX_CPUS=8 and
#      8 GiB + HOTPLUG_MIB=24576 (8x32), so oc-ci can resize a clone to 4x16 or
#      8x32 after restore (4x16 verified; 8x32 not yet).
#   3. oc-ci onto it: a service that is not ready (no golden yet) finds it by
#      itself within a minute; one serving another golden is restarted, only
#      with no clone running (a restart cancels every job), else the next
#      timer run tries again.
#   4. Every other ghcr-* golden is removed once oc-ci no longer serves it.
#      A golden built by hand (any other name) is never removed.
#
# Test hooks (src/ci/vm-ci-golden-pull.test.ts): OC_CI_PULL_MARKER, OC_CI_PULL_ENV,
# OC_CI_PULL_PIN, OC_CI_PULL_REGISTRY (http(s)://host[:port] instead of
# https://ghcr.io), OC_CI_PULL_BUILD (instead of ci-golden/build.sh),
# OC_CI_PULL_STATUS (a command printing oc-ci's status JSON), OC_CI_PULL_LOCK.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASE="$(cd "$HERE/../.." && pwd)"
MARKER="${OC_CI_PULL_MARKER:-/etc/opencomputer/ci.enabled}"
CI_ENV="${OC_CI_PULL_ENV:-/etc/opencomputer/ci.env}"
PIN_FILE="${OC_CI_PULL_PIN:-$RELEASE/deploy/ci-golden.pin}"
REGISTRY="${OC_CI_PULL_REGISTRY:-https://ghcr.io}"
BUILD="${OC_CI_PULL_BUILD:-$HERE/ci-golden/build.sh}"
LOCK="${OC_CI_PULL_LOCK:-/run/oc-ci-golden-pull.lock}"
REPOSITORY=ghcr.io/diggerhq/oc-ci-golden
ARTIFACT_TYPE=application/vnd.opencomputer.ci-golden.v1
DISK_TYPE=application/vnd.opencomputer.ci-golden.disk.v1.qcow2+zstd
META_TYPE=application/vnd.opencomputer.ci-golden.meta.v1+json
PULL_MIN_FREE_GIB="${PULL_MIN_FREE_GIB:-140}"
MAX_CPUS="${MAX_CPUS:-8}"
HOTPLUG_MIB="${HOTPLUG_MIB:-24576}"
DL=(--connect-timeout 15 --speed-limit 100000 --speed-time 30 --retry 5 --retry-delay 2 --retry-all-errors)

log() { printf '== ci-golden-pull: %s\n' "$*"; }
warn() { printf 'WARNING: ci-golden-pull: %s\n' "$*" >&2; }
die() { printf 'ERROR: ci-golden-pull: %s\n' "$*" >&2; exit 1; }

# KEY=value from ci.env, without sourcing it (ci-vm.sh's).
setting() {
  { sed -n "s/^[[:space:]]*$1=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*\$/\1/p" "$CI_ENV" 2>/dev/null || true; } | tail -1
}

# oc-ci's status, or nothing when it does not answer (stopped, starting).
status() {
  if [[ -n ${OC_CI_PULL_STATUS:-} ]]; then bash -c "$OC_CI_PULL_STATUS" 2>/dev/null || true; return 0; fi
  systemctl is-active -q oc-ci.service || return 0
  (cd "$RELEASE" && OC_CI_CONTROL=/run/oc-ci/control.sock ./node_modules/.bin/tsx src/ci/main.ts status 2>/dev/null) || true
}

# The golden.json "source" of golden <dir>, or nothing.
source_of() { jq -r '.source // empty' "$1/golden.json" 2>/dev/null || true; }

[[ -f $MARKER ]] || { log "CI is off here; nothing to pull"; exit 0; }
[[ "$(setting OC_CI_GOLDEN_PULL)" != off ]] || { log "OC_CI_GOLDEN_PULL=off in $CI_ENV; the golden is the operator's"; exit 0; }
[[ -f $PIN_FILE ]] || { log "no $PIN_FILE in this release; the golden stays as it is"; exit 0; }
pin="$(tr -d '[:space:]' < "$PIN_FILE")"
[[ $pin =~ ^ghcr\.io/diggerhq/oc-ci-golden@(sha256:([0-9a-f]{64}))$ ]] || die "$PIN_FILE is not $REPOSITORY@sha256:<digest>: '$pin'"
digest="${BASH_REMATCH[1]}" hex="${BASH_REMATCH[2]}"
name="ghcr-${hex::12}"

exec 9>"$LOCK"
flock -n 9 || { log "another pull runs"; exit 0; }

CI_ROOT="$(setting OC_CI_ROOT)"
CI_ROOT="${CI_ROOT:-/data/ci}"
GOLDEN="$CI_ROOT/golden"
[[ -d $GOLDEN ]] || die "$GOLDEN is missing (deploy/vm/ci-runner.sh install)"

if [[ "$(source_of "$GOLDEN/current")" == "$pin" ]]; then
  log "golden/current is $pin already"
elif [[ -d $GOLDEN/$name && "$(source_of "$GOLDEN/$name")" == "$pin" ]]; then
  log "golden/$name is $pin; making it current"
  ln -sfn "$name" "$GOLDEN/current.new" && mv -T "$GOLDEN/current.new" "$GOLDEN/current"
  chown -h oc-ci:oc-ci "$GOLDEN/current" 2>/dev/null || true
else
  [[ ! -e $GOLDEN/$name ]] || die "$GOLDEN/$name exists but is not $pin; remove it to pull"
  command -v zstd >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends zstd

  log "pulling $pin"
  host="${REGISTRY#*://}" repo="${REPOSITORY#*/}"
  token="$(curl -fsS -m 30 --retry 3 "$REGISTRY/token?scope=repository:$repo:pull" | jq -r .token)" \
    || die "no pull token from $host"
  auth() { printf 'Authorization: Bearer %s\n' "$token"; }
  work="$GOLDEN/.pull-${hex::12}"
  rm -rf "$work"; install -d -m 0700 "$work"
  trap 'rm -rf "$work"' EXIT
  curl "${DL[@]}" -fsS -H @<(auth) -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
    "$REGISTRY/v2/$repo/manifests/$digest" -o "$work/manifest.json" || die "no manifest $digest in $REPOSITORY"
  echo "$hex  $work/manifest.json" | sha256sum -c --status || die "the manifest the registry sent is not $digest"
  [[ "$(jq -r '.artifactType // .config.mediaType' "$work/manifest.json")" == "$ARTIFACT_TYPE" ]] \
    || die "$pin is not a CI golden disk ($ARTIFACT_TYPE)"
  # Each layer by its own digest, checked against it and its size: only what the pinned manifest names.
  blob() {
    local d=$1 size=$2 out=$3
    [[ $d =~ ^sha256:[0-9a-f]{64}$ && $size =~ ^[0-9]+$ ]] || die "$pin names a malformed layer for $out"
    curl "${DL[@]}" -fsSL -H @<(auth) "$REGISTRY/v2/$repo/blobs/$d" -o "$work/$out" || die "download of $out ($d) failed"
    [[ "$(stat -c %s "$work/$out")" == "$size" ]] || die "$out is not $size bytes"
    echo "${d#sha256:}  $work/$out" | sha256sum -c --status || die "$out is not $d"
  }
  # disk.json: one layer. The disk: its parts, in their names' order (disk.qcow2.zst.000, ...).
  read -r d size < <(jq -r --arg t "$META_TYPE" '[.layers[] | select(.mediaType == $t)] | if length == 1 then "\(.[0].digest) \(.[0].size)" else "- -" end' "$work/manifest.json")
  blob "$d" "$size" disk.json
  mapfile -t parts < <(jq -r --arg t "$DISK_TYPE" '[.layers[] | select(.mediaType == $t)]
    | sort_by(.annotations["org.opencontainers.image.title"]) | .[] | "\(.digest) \(.size) \(.annotations["org.opencontainers.image.title"])"' "$work/manifest.json")
  (( ${#parts[@]} > 0 )) || die "$pin has no $DISK_TYPE layer"
  # Room for the parts, the disk they make and its snapshot (the golden's memory), and some.
  zst="$(jq --arg t "$DISK_TYPE" '[.layers[] | select(.mediaType == $t) | .size] | add' "$work/manifest.json")"
  alloc="$(jq -r '.diskAllocatedBytes // .diskBytes // 0' "$work/disk.json")"
  [[ $zst =~ ^[0-9]+$ && $alloc =~ ^[0-9]+$ ]] || die "$pin's sizes are malformed"
  need_gib=$(( (zst + alloc) / 1073741824 + 8 + 10 ))
  (( need_gib >= PULL_MIN_FREE_GIB )) || need_gib=$PULL_MIN_FREE_GIB
  free_gib=$(( $(df --output=avail -k "$GOLDEN" | tail -1) / 1048576 ))
  (( free_gib >= need_gib )) || die "$GOLDEN has $free_gib GiB free; this pull needs $need_gib"
  i=0
  for p in "${parts[@]}"; do
    read -r d size title <<<"$p"
    [[ $title == "$(printf 'disk.qcow2.zst.%03d' "$i")" ]] || die "$pin's disk parts are not disk.qcow2.zst.000 on: '$title'"
    blob "$d" "$size" "$title"
    i=$(( i + 1 ))
  done
  log "${#parts[@]} parts, $(( zst / 1048576 )) MiB; decompressing"
  cat "$work"/disk.qcow2.zst.* | zstd -d -q --long=27 -o "$work/disk.qcow2"
  rm -f "$work"/disk.qcow2.zst.*
  log "snapshotting it here (build.sh --from)"
  GOLDEN_SOURCE="$pin" CI_ROOT="$CI_ROOT" MAX_CPUS="$MAX_CPUS" HOTPLUG_MIB="$HOTPLUG_MIB" \
    bash "$BUILD" --from "$work/disk.qcow2" "$name"
  rm -rf "$work"; trap - EXIT
fi

# oc-ci onto golden/current.
current="$(basename "$(readlink -f "$GOLDEN/current")")"
st="$(status)"
serving="$(jq -r '.golden // empty' <<<"$st" 2>/dev/null || true)"
if [[ -z $st ]]; then
  log "oc-ci does not answer; it stages $current when it starts"
elif [[ $serving == "$current" ]]; then
  log "oc-ci serves $current"
elif [[ -z $serving ]]; then
  log "oc-ci has no golden; it picks up $current within a minute"
elif jq -e '.ok and (.clones | length == 0)' >/dev/null <<<"$st"; then
  log "oc-ci serves $serving and is idle; restarting it onto $current"
  systemctl restart oc-ci.service
  serving="$current"
else
  warn "oc-ci serves $serving with jobs running; it moves to $current when a later run finds it idle"
fi

# Our goldens that nothing uses: not current, not served. Not while a running oc-ci does not say what it serves.
if [[ -z $st ]] && systemctl is-active -q oc-ci.service; then exit 0; fi
for d in "$GOLDEN"/ghcr-*; do
  [[ -d $d && ! -L $d ]] || continue
  n="$(basename "$d")"
  [[ $n == "$current" || $n == "$serving" ]] && continue
  log "removing golden/$n (neither current nor served)"
  rm -rf "$d"
done
