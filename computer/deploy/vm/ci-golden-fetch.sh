#!/usr/bin/env bash
# A CI golden disk from the registry, for CI's own jobs (work 168): ci-golden.yml
# fetches the base to build the layer on, and the container job the golden with
# its base. Computers pull with ci-golden-pull.sh instead (anonymous, every
# blob checked against the pinned manifest, no oras).
#
#   ci-golden-fetch.sh <ref> <dir>    <dir>/disk.qcow2 and <dir>/disk.json; when disk.json
#                                     names a base ("base.ref", a layer's), <dir>/base.qcow2
#                                     and <dir>/base.json from it too, so the layer's
#                                     backing file (base.qcow2) is beside it
#
# <ref> is ghcr.io/diggerhq/oc-ci-golden:<tag> or @sha256:<digest>; a base is
# fetched by the digest the layer names. Needs oras (logged in, or the package
# public), zstd and jq, and room for the parts and the disk they make.
set -euo pipefail

log() { printf '== ci-golden-fetch: %s\n' "$*" >&2; }
die() { printf 'ERROR: ci-golden-fetch: %s\n' "$*" >&2; exit 1; }

(($# == 2)) || die "usage: ci-golden-fetch.sh <ref> <dir>"
ref=$1 dir=$2
install -d "$dir"

# fetch <ref> <name>: <dir>/<name>.qcow2 and <dir>/<name>.json.
fetch() {
  local r=$1 name=$2 t0=$SECONDS parts="$dir/.parts-$2"
  [[ ! -e $dir/$name.qcow2 ]] || die "$dir/$name.qcow2 exists"
  rm -rf "$parts"
  oras pull "$r" -o "$parts" >&2 || die "could not pull $r"
  compgen -G "$parts/disk.qcow2.zst.*" >/dev/null || die "$r has no disk.qcow2.zst parts"
  [[ -f $parts/disk.json ]] || die "$r has no disk.json"
  cat "$parts"/disk.qcow2.zst.* | zstd -d -q --long=27 -o "$dir/$name.qcow2"
  mv "$parts/disk.json" "$dir/$name.json"
  rm -rf "$parts"
  log "$r: $dir/$name.qcow2 in $(( SECONDS - t0 )) s"
}

fetch "$ref" disk
base="$(jq -r '.base.ref // empty' "$dir/disk.json")"
if [[ -n $base ]]; then
  [[ $base =~ ^ghcr\.io/diggerhq/oc-ci-golden@sha256:[0-9a-f]{64}$ ]] || die "$ref names a base that is not a digest of oc-ci-golden: '$base'"
  fetch "$base" base
fi
