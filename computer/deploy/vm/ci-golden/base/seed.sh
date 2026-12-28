#!/usr/bin/env bash
# The base disk's cloud-init user-data (work 168), on stdout: build.sh --base
# (and build.sh <name>) puts it in the install boots' seed. Here, not in
# build.sh, because it is part of what makes the base: this directory's tree
# is the base's tag.
#
#   seed.sh    with RUNNER_IMAGES_TAG and RUNNER_IMAGES_COMMIT set (base.env's, checked by build.sh)
#
# The first boot runs runner-images.sh 1 (cloud-init's runcmd) and powers off;
# the second (the template's reboot) runs runner-images.sh 2 as a service after
# cloud-init, which powers off when it ends. User packer is the build user
# runner-images.sh runs the scripts as (and removes).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${RUNNER_IMAGES_TAG:?}" "${RUNNER_IMAGES_COMMIT:?}"
settings="$(printf 'RUNNER_IMAGES_TAG=%s\nRUNNER_IMAGES_COMMIT=%s\n' "$RUNNER_IMAGES_TAG" "$RUNNER_IMAGES_COMMIT" | base64 -w0)"
cat <<EOF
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
    content: $(base64 -w0 "$HERE/runner-images.sh")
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
