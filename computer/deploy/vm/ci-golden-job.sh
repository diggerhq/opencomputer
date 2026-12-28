#!/usr/bin/env bash
# The steps ci-golden.yml's base and layer jobs share (work 168), on a GitHub runner.
#
#   ci-golden-job.sh vmm               /dev/kvm opened, the build's packages, the VMM (ci-runner.sh vmm)
#   ci-golden-job.sh log <file>        a build's serial-install.log: its step lines, its last 300
#                                      lines without escapes, and a copy in $RUNNER_TEMP for the
#                                      artifact; nothing when there is none
#   ci-golden-job.sh compress <dir>    <dir>/disk.qcow2 as zstd 2 GiB parts disk.qcow2.zst.000, ...
#                                      (the file goes), its sizes in the job summary
set -euo pipefail

summary() { tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

case "${1:-}" in
  vmm)
    # The build's VMM runs as root, but a runner image may leave /dev/kvm
    # to the kvm group; open it as GitHub's own runners do.
    test -c /dev/kvm || { echo "::error::this runner has no /dev/kvm"; exit 1; }
    if ! sudo test -r /dev/kvm -a -w /dev/kvm || ! test -w /dev/kvm; then sudo chmod 666 /dev/kvm; fi
    ls -l /dev/kvm
    nproc; free -g
    # The runner's package lists are older than its mirror: refreshed, or a 404.
    sudo apt-get update -q
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends qemu-utils cloud-image-utils zstd jq
    sudo "$(dirname "${BASH_SOURCE[0]}")/ci-runner.sh" vmm
    ;;
  log)
    f="${2:?}"
    sudo test -f "$f" || { echo "no install log"; exit 0; }
    # One line per step, with its time; then the end.
    sudo grep -a '^OC-CI-GOLDEN ' "$f" | tr -d '\r' || true
    sudo tail -n 300 "$f" | sed -E $'s/\x1b\\[[0-9;?]*[A-Za-z]//g; s/\r//g'
    sudo install -m 0644 "$f" "$RUNNER_TEMP/serial-install.log"
    ;;
  compress)
    cd "${2:?}"
    sudo chown -R "$(id -u):$(id -g)" .
    cat disk.json
    echo "disk.qcow2: $(du -h --apparent-size disk.qcow2 | cut -f1) file, $(du -h disk.qcow2 | cut -f1) allocated" | summary
    t0=$SECONDS
    # -9: -19 takes ~3 min a GB on 4 vCPUs, for ~10% less.
    zstd -q -9 -T0 --long=27 -c disk.qcow2 | split -b 2G -d -a 3 - disk.qcow2.zst.
    rm disk.qcow2
    ls -l disk.qcow2.zst.*
    echo "disk.qcow2.zst: $(cat disk.qcow2.zst.* | wc -c) bytes in $(find . -maxdepth 1 -name 'disk.qcow2.zst.*' | wc -l) parts; zstd $(( SECONDS - t0 )) s" | summary
    ;;
  *) echo "usage: ci-golden-job.sh vmm | log <file> | compress <dir>" >&2; exit 2 ;;
esac
