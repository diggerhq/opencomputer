#!/usr/bin/env bash
# CI's own disk (work 168): a second data disk at LUN 1, attached by the
# gateway when the computer's CI is on (lifecycle `enableCiDisk`), mounted at
# /ci for oc-ci's goldens, clone overlays and logs, so CI's I/O never competes
# with the sessions' /data. Without it, CI uses /data/ci as before.
#
# ci-runner.sh install puts this at /usr/local/libexec/oc-ci/oc-ci-disk, run
# by oc-ci-disk.service before oc-ci.service on boot and by oc-ci-disk.timer
# every 2 minutes (Azure hot-attaches the disk to a running VM; it appears as
# /dev/disk/azure/data/by-lun/1 on NVMe sizes, /dev/disk/azure/scsi1/lun1 on
# SCSI ones).
#
# Each run:
#   1. The disk, when attached: formatted ext4 label oc-ci ONLY when provably
#      blank (no filesystem, no partition, no signature per wipefs); an ext4
#      labelled oc-ci is kept; anything else is refused and left alone (CI
#      stays on /data/ci). Never the root disk, /data's disk, or a device
#      mounted elsewhere. Mounted at /ci by UUID from fstab (nofail: a missing
#      disk never blocks boot), with /ci/{golden,clones,logs} for oc-ci.
#      A disk the gateway grew (a bigger CI_DISK_GIB: lifecycle
#      `enableCiDisk` grows it in place) gets its ext4 grown online
#      (resize2fs; a SCSI disk rescanned first) once it is 1 GiB bigger.
#   2. OC_CI_ROOT in /etc/opencomputer/ci.env: /ci when it is mounted,
#      /data/ci (the line commented out) when not. A root the operator set to
#      anything else is theirs and left alone. Changing it waits until oc-ci
#      runs no clone (no oc-ci-vm-* unit): oc-ci is stopped, the goldens are
#      copied to /ci the first time (/data/ci is left as it is), the line is
#      written, and oc-ci started again.
#
# Test hooks (src/ci/vm-ci-disk.test.ts): OC_CI_DISK_DEVICES (space separated
# candidates), OC_CI_DISK_MNT, OC_CI_DISK_DATA, OC_CI_DISK_ENV, OC_CI_DISK_FSTAB;
# OC_CI_DISK_TEST=1 accepts regular files as devices.
set -euo pipefail

MNT="${OC_CI_DISK_MNT:-/ci}"
DATA="${OC_CI_DISK_DATA:-/data}"
CI_ENV="${OC_CI_DISK_ENV:-/etc/opencomputer/ci.env}"
FSTAB="${OC_CI_DISK_FSTAB:-/etc/fstab}"
read -r -a DEVICES <<<"${OC_CI_DISK_DEVICES:-/dev/disk/azure/data/by-lun/1 /dev/disk/azure/scsi1/lun1}"
LABEL=oc-ci
USER_=oc-ci
FALLBACK="$DATA/ci"

log() { printf '== ci-disk: %s\n' "$*"; }
warn() { printf 'WARNING: ci-disk: %s\n' "$*" >&2; }

is_dev() { [[ -b $1 ]] || [[ ${OC_CI_DISK_TEST:-} == 1 && -f $1 ]]; }

# What to do with a device: format (blank), keep (ours) or refuse: <why>.
# Args: fstype label partitions signatures.
decide() {
  local fstype=$1 label=$2 nparts=$3 sigs=$4
  if [[ -z $fstype ]]; then
    if (( nparts != 0 || sigs != 0 )); then echo "refuse: partitions or signatures but no filesystem we recognize"; else echo format; fi
  elif [[ $fstype == ext4 && $label == "$LABEL" ]]; then
    echo keep
  else
    echo "refuse: holds $fstype label '$label', expected ext4 label '$LABEL'"
  fi
}

# The OC_CI_ROOT the env file sets (empty: none, oc-ci's default /data/ci).
env_root() {
  [[ -f $CI_ENV ]] || return 0
  sed -n "s/^[[:space:]]*OC_CI_ROOT=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}[[:space:]]*\$/\1/p" "$CI_ENV" 2>/dev/null | tail -1
}

# Writes the env file with OC_CI_ROOT=$1, or with the line commented out for the default.
write_env_root() {
  local root=$1 line tmp
  if [[ $root == "$FALLBACK" ]]; then line="# OC_CI_ROOT=$FALLBACK"; else line="OC_CI_ROOT=$root"; fi
  tmp="$(mktemp)"
  if [[ -f $CI_ENV ]] && grep -qE '^[[:space:]#]*OC_CI_ROOT=' "$CI_ENV"; then
    # The first OC_CI_ROOT line (set or commented) becomes ours; any later one goes.
    awk -v line="$line" '/^[[:space:]#]*OC_CI_ROOT=/ { if (!done) print line; done = 1; next } { print }' "$CI_ENV" > "$tmp"
  else
    { [[ -f $CI_ENV ]] && cat "$CI_ENV"; printf '%s\n' "$line"; } > "$tmp"
  fi
  install -m 0644 "$tmp" "$CI_ENV"
  rm -f "$tmp"
}

# The device under /ci's disk, or nothing. Sets $dev.
find_device() {
  local l
  dev=""
  for l in "${DEVICES[@]}"; do
    if is_dev "$l"; then dev="$(readlink -f "$l")"; return 0; fi
  done
  return 1
}

# Formats when blank, checks, adds the fstab line and mounts. 0: mounted.
# Called under `||`, where set -e does not apply: every step checks itself.
mount_disk() {
  local root_dev data_dev fstype label nparts sigs verdict uuid line
  root_dev="$(findmnt -no SOURCE / | xargs -r lsblk -no PKNAME 2>/dev/null | head -1 || true)"
  [[ -n $root_dev && $dev == "/dev/$root_dev" ]] && { warn "$dev is the root disk; refusing"; return 1; }
  data_dev="$(findmnt -no SOURCE "$DATA" 2>/dev/null || true)"
  if [[ -n $data_dev ]]; then
    [[ $dev == "$data_dev" || "/dev/$(lsblk -no PKNAME "$data_dev" 2>/dev/null | head -1)" == "$dev" ]] \
      && { warn "$dev is $DATA's disk; refusing"; return 1; }
  fi
  findmnt -rno SOURCE | grep -qx "$dev" && { warn "$dev is mounted somewhere else; refusing"; return 1; }

  fstype="$(blkid -p -o value -s TYPE "$dev" 2>/dev/null || true)"
  label="$(blkid -p -o value -s LABEL "$dev" 2>/dev/null || true)"
  nparts="$(lsblk -nro NAME "$dev" | tail -n +2 | wc -l)"
  sigs="$(wipefs --no-act --noheadings "$dev" 2>/dev/null | wc -l)"
  verdict="$(decide "$fstype" "$label" "$nparts" "$sigs")"
  case $verdict in
    format)
      log "formatting BLANK device $dev as ext4 label=$LABEL"
      mkfs.ext4 -q -L "$LABEL" -m 0 "$dev" || { warn "mkfs.ext4 $dev failed"; return 1; }
      ;;
    keep) ;;
    *) warn "$dev ${verdict#refuse: }; not touching it, CI stays on $FALLBACK"; return 1 ;;
  esac

  uuid="$(blkid -p -o value -s UUID "$dev")"
  [[ -n $uuid ]] || { warn "no UUID on $dev"; return 1; }
  line="UUID=$uuid $MNT ext4 defaults,noatime,nofail,x-systemd.device-timeout=10s 0 2"
  if grep -qE "^[^#]*[[:space:]]${MNT}[[:space:]]" "$FSTAB"; then
    grep -qxF "$line" "$FSTAB" || sed -i -E "\|^[^#]*[[:space:]]${MNT}[[:space:]]|c\\$line" "$FSTAB" || return 1
  else
    echo "$line" >> "$FSTAB" || return 1
  fi
  install -d -m 0755 "$MNT" || return 1
  systemctl daemon-reload 2>/dev/null || true
  mount "$MNT" || { warn "mounting $dev at $MNT failed"; return 1; }
  log "mounted $dev at $MNT"
}

# /ci's ext4 to its disk's size, when the disk grew; online, never shrinking.
grow_fs() {
  local src kdev dev_bytes fs_bytes bc bs
  src="$(findmnt -no SOURCE "$MNT" 2>/dev/null || true)"
  [[ -n $src ]] && is_dev "$src" || return 0
  kdev="$(basename "$(readlink -f "$src")")"
  # A SCSI disk shows its new size after a rescan; an NVMe namespace by itself.
  if [[ -w /sys/block/$kdev/device/rescan ]]; then echo 1 > "/sys/block/$kdev/device/rescan" 2>/dev/null || true; fi
  dev_bytes="$(blockdev --getsize64 "$src" 2>/dev/null || echo 0)"
  read -r bc bs < <(tune2fs -l "$src" 2>/dev/null | awk -F: '/^Block count/ {c=$2} /^Block size/ {s=$2} END {print c+0, s+0}')
  fs_bytes=$(( bc * bs ))
  (( fs_bytes > 0 && dev_bytes - fs_bytes >= 1073741824 )) || return 0
  log "growing $MNT from $(( fs_bytes >> 30 )) to $(( dev_bytes >> 30 )) GiB: its disk grew"
  resize2fs "$src" >/dev/null 2>&1 || warn "resize2fs $src failed; $MNT stays $(( fs_bytes >> 30 )) GiB"
}

# No clone running: oc-ci's clones are its transient oc-ci-vm-<k> units (ci-vm.sh).
idle() { [[ -z "$(systemctl list-units --plain --no-legend 'oc-ci-vm-*' 2>/dev/null)" ]]; }

# The goldens, the first time CI moves to /ci; /data/ci keeps its copy.
copy_goldens() {
  local src="$FALLBACK/golden" dst="$MNT/golden"
  [[ -d $src && -n "$(ls -A "$src" 2>/dev/null)" ]] || return 0
  [[ -z "$(ls -A "$dst" 2>/dev/null)" ]] || return 0
  log "copying the goldens from $src to $dst"
  # Explicit checks: under `if !` set -e does not apply.
  rm -rf "$dst.copy" || return 1
  cp -a "$src" "$dst.copy" || { rm -rf "$dst.copy"; return 1; }
  rm -rf "$dst" || return 1
  mv -T "$dst.copy" "$dst" || return 1
}

run() {
  local want current active=0
  if ! mountpoint -q "$MNT" && find_device; then mount_disk || true; fi
  if mountpoint -q "$MNT"; then
    grow_fs
    if id "$USER_" >/dev/null 2>&1; then
      install -d -m 0750 -o "$USER_" -g "$USER_" "$MNT/golden" "$MNT/clones" "$MNT/logs"
    else
      install -d -m 0750 "$MNT/golden" "$MNT/clones" "$MNT/logs"
    fi
    want=$MNT
  else
    want=$FALLBACK
  fi

  current="$(env_root)"
  [[ -n $current ]] || current=$FALLBACK
  if [[ $current != "$MNT" && $current != "$FALLBACK" ]]; then
    log "OC_CI_ROOT=$current is the operator's; leaving it"
    return 0
  fi
  [[ $current == "$want" ]] && return 0

  if systemctl is-active -q oc-ci.service 2>/dev/null; then
    idle || { log "oc-ci runs clones; CI moves to $want once it is idle"; return 0; }
    active=1
    systemctl stop oc-ci.service
  fi
  if [[ $want == "$MNT" ]] && ! copy_goldens; then
    warn "copying the goldens to $MNT failed; CI stays on $current"
  else
    write_env_root "$want"
    log "CI root is now $want"
  fi
  # --no-block: oc-ci.service is After=oc-ci-disk.service, so a blocking start
  # from inside this unit waits on itself and both hang.
  if (( active )); then systemctl start --no-block oc-ci.service; fi
}

case "${1:-run}" in
  run) run ;;
  decide) shift; decide "$@" ;;
  *) echo "usage: ci-disk.sh [run]" >&2; exit 2 ;;
esac
