#!/bin/bash
# The golden's base disk, inside the VM build.sh --base boots (work 168):
# GitHub's ubuntu-24.04 hosted runner image, built from actions/runner-images at
# a pinned release (base.env: RUNNER_IMAGES_TAG, its commit checked) by running
# what its Packer template (images/ubuntu/templates/build.ubuntu-24_04.pkr.hcl)
# runs, in its order and the way it runs it, then GitHub's provisioning (user
# runner). As Blacksmith, Ubicloud and RunsOn do: jobs find the tools GitHub's
# runners have (shellcheck, the hosted tool cache, ...). Ours (the Actions
# runner, the guest agent) is the layer on top (../layer.sh), so a change to it
# never rebuilds this.
#
#   runner-images.sh 1   first install boot (cloud-init runcmd): the template up to
#                        its reboot (list-dpkg.sh); the VM powers off and build.sh
#                        boots it again (that is the reboot)
#   runner-images.sh 2   second install boot (oc-ci-golden-install.service): the rest
#                        (cleanup, software report and tests, configure-system,
#                        post-build validation), then what GitHub's deprovisioning
#                        and provisioning do: the build user goes, user runner is
#                        made from the /etc/skel the scripts filled (nvm, rustup,
#                        dotnet tools) and /opt/post-generation runs for it; the
#                        base is cleaned for the layer's boot (cloud-init stays
#                        on, cleaned, for its seed) and the VM powers off
#
# Packer runs each script as its build user through sudo ("sudo sh -c '{{ .Vars }}
# {{ .Path }}'", so SUDO_USER is set: install-pypy.sh reads it); so does this,
# as user packer (uid 1000, the build user's on Azure), which then goes;
# runner is uid 1001 as on GitHub's runners. The script list is the template's:
# phase 1 checks it against the template before anything runs, so a new
# RUNNER_IMAGES_TAG that adds, drops or reorders a script fails at once.
# Scripts that resolve a "latest" at build time can break after the release;
# `patches` applies upstream's later fix to them (each fails the build once a
# newer tag has it, so it is dropped then), and skips the one test of Azure's
# disks (sd*, nvme*n*) where there are none (the VM's are virtio-blk).
#
# Settings: /etc/oc-ci-golden.env (seed.sh writes base.env there): RUNNER_IMAGES_TAG,
# RUNNER_IMAGES_COMMIT.
# Output: /var/log/oc-ci-golden/<phase>.log; the console (build.sh's serial log)
# gets one line per step with the time, the end of the log when a step fails, and
# OC-CI-GOLDEN-PHASE1-OK / OC-CI-GOLDEN-BASE-OK when a phase is done (and
# OC-CI-GOLDEN-PHASE2 when phase 2 starts: build.sh gives up without it in 15 min).
set -Eeuo pipefail

PHASE="${1:-}"
[[ $PHASE == 1 || $PHASE == 2 ]] || { echo "usage: runner-images.sh 1|2" >&2; exit 2; }
# shellcheck source=/dev/null
. /etc/oc-ci-golden.env
SRC=/var/lib/oc-ci-golden/runner-images
TPL=$SRC/images/ubuntu
TEMPLATE=$TPL/templates/build.ubuntu-24_04.pkr.hcl
IMAGE_FOLDER=/imagegeneration
HELPERS=$IMAGE_FOLDER/helpers
INSTALLERS=$IMAGE_FOLDER/installers
IMAGEDATA_FILE=$IMAGE_FOLDER/imagedata.json
IMAGE_VERSION="${RUNNER_IMAGES_TAG#ubuntu24/}"
IMAGE_OS=ubuntu24
BUILD_USER=packer
LOGS=/var/log/oc-ci-golden
LOG=$LOGS/$PHASE.log
STEP=start

cd /
install -d -m 0755 "$LOGS"
exec >>"$LOG" 2>&1
say() { printf 'OC-CI-GOLDEN %s %s\n' "$(date -u +%T)" "$*" > /dev/console; echo "== $*"; }
failed() { say "FAILED at $STEP; the end of $LOG:"; tail -n 300 "$LOG" > /dev/console || true; }
# On any exit but success, wherever it happened (a function, a subshell's exit).
on_exit() { local rc=$?; [[ $rc == 0 ]] || failed; }
trap on_exit EXIT

# The template's three ways to run a script, with its variables (KEY=value ...):
#   root    execute_command "sudo sh -c '{{ .Vars }} {{ .Path }}'"
#   pwsh    execute_command "sudo sh -c '{{ .Vars }} pwsh -f {{ .Path }}'"
#   user    the build user itself ("/bin/sh -c '{{ .Vars }} {{ .Path }}'", and inline
#           steps without an execute_command), over SSH: pam_env gives it
#           /etc/environment, whose PATH has the installs' bin directories
#           (/opt/pipx_bin: ansible, which the software report runs); sudo
#           gives secure_path instead, so the step reads /etc/environment itself
# Packer runs them over SSH with no terminal, so debconf falls back to
# noninteractive even where the template sets no DEBIAN_FRONTEND
# (configure-environment.sh's dpkg-reconfigure man-db); here the console is
# a terminal and whiptail gives up on it. So every step gets no terminal:
# DEBIAN_FRONTEND=noninteractive and no stdin.
run() {
  local how=$1 cmd=$2; shift 2
  STEP="$(basename "${cmd%% *}")"
  say "$STEP"
  case $how in
    root) sudo -u "$BUILD_USER" -H -- sudo env "$D" "$@" sh -c "$cmd" ;;
    pwsh) sudo -u "$BUILD_USER" -H -- sudo env "$D" "$@" pwsh -f "$cmd" ;;
    user) sudo -u "$BUILD_USER" -H -- env "$D" "$@" sh -c "set -a; . /etc/environment; set +a; $cmd" ;;
  esac </dev/null
}
H="HELPER_SCRIPTS=$HELPERS"
I="INSTALLER_SCRIPT_FOLDER=$INSTALLERS"
D=DEBIAN_FRONTEND=noninteractive
b() { echo "$INSTALLERS/$1"; }

# Every scripts/build/<file> of the template, in its order: what the two phases run.
SCRIPTS=(
  configure-apt-mock.sh install-ms-repos.sh configure-apt-sources.sh configure-apt.sh configure-limits.sh
  configure-image-data.sh configure-environment.sh install-apt-vital.sh install-powershell.sh
  Install-PowerShellModules.ps1 Install-PowerShellAzModules.ps1
)
MAIN=(
  install-actions-cache.sh install-apt-common.sh install-azcopy.sh install-azure-cli.sh
  install-azure-devops-cli.sh install-bicep.sh install-apache.sh install-aws-tools.sh install-clang.sh
  install-swift.sh install-cmake.sh install-codeql-bundle.sh install-awf.sh install-container-tools.sh
  install-dotnetcore-sdk.sh install-microsoft-edge.sh install-gcc-compilers.sh install-firefox.sh
  install-gfortran.sh install-git.sh install-git-lfs.sh install-github-cli.sh install-google-chrome.sh
  install-google-cloud-cli.sh install-haskell.sh install-java-tools.sh install-kubernetes-tools.sh
  install-miniconda.sh install-kotlin.sh install-mysql.sh install-nginx.sh install-nvm.sh
  install-nodejs.sh install-copilot-cli.sh install-bazel.sh install-php.sh install-postgresql.sh
  install-pulumi.sh install-ruby.sh install-rust.sh install-julia.sh install-selenium.sh
  install-packer.sh install-vcpkg.sh configure-dpkg.sh install-yq.sh install-android-sdk.sh
  install-pypy.sh install-python.sh install-zstd.sh install-ninja.sh
)
LATE=(
  install-docker.sh Install-Toolset.ps1 Configure-Toolset.ps1 install-pipx-packages.sh install-homebrew.sh
  configure-snap.sh list-dpkg.sh cleanup.sh configure-system.sh post-build-validation.sh
)

# Changes to the template's files, each made only where its text is still
# there (a newer RUNNER_IMAGES_TAG that changed it fails the build: look again):
# - fixes upstream made after the pinned release, to scripts that resolve a
#   "latest" at build time and broke since (dropped once a tag has the fix);
# - tests of Azure's hardware our VMs do not have, skipped only where it is absent.
# patch <file> <old> <new>: the one <old> in <file> made <new>.
patch() {
  local f=$1 old=$2 new=$3 text
  grep -qF -- "$old" "$f" || { say "patch: $(basename "$f") changed; look at its patch again"; exit 1; }
  text="$(cat "$f")"
  printf '%s\n' "${text/"$old"/"$new"}" > "$f"
  grep -qF -- "$new" "$f" || { say "patch: $(basename "$f") not patched"; exit 1; }
}
patches() {
  STEP=patches
  # #15451 (7f49f534cd, 2026-12-07): Kotlin 2.5.0 added a
  # kotlin-compiler-graalvm-native-image-*.zip, a second match.
  patch "$INSTALLERS/install-kotlin.sh" \
    '"contains(\"kotlin-compiler\") and endswith(\".zip\")"' \
    '"test(\"/kotlin-compiler-[0-9][0-9.]*zip$\")"'
  # The check of configure-environment.sh's udev rule on Azure's disks (sd*,
  # nvme*n*) wants one; the VM's (build's and computers') are virtio-blk, vd*.
  # The rule's own tests still run.
  patch "$TPL/scripts/tests/System.Tests.ps1" \
    'It "All SCSI and NVMe devices have read_ahead_kb set to 128" {' \
    'It "All SCSI and NVMe devices have read_ahead_kb set to 128" -Skip:(-not (Get-ChildItem "/sys/block/sd*", "/sys/block/nvme*n*" -ErrorAction SilentlyContinue)) {'
}

if [[ $PHASE == 1 ]]; then
  # A first boot runs apt's daily jobs, which hold dpkg's and debconf's locks
  # that the scripts need (configure-apt.sh stops only their timers).
  STEP=apt-daily
  systemctl stop apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service \
    unattended-upgrades.service 2>/dev/null || true
  for _ in $(seq 120); do
    fuser /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/debconf/config.dat \
      >/dev/null 2>&1 || break
    sleep 5
  done
  STEP=source
  say "actions/runner-images $RUNNER_IMAGES_TAG"
  rm -rf "$SRC"; install -d "$(dirname "$SRC")"
  git clone -q --depth 1 --branch "$RUNNER_IMAGES_TAG" https://github.com/actions/runner-images.git "$SRC"
  [[ "$(git -C "$SRC" rev-parse HEAD)" == "$RUNNER_IMAGES_COMMIT" ]] \
    || { say "$RUNNER_IMAGES_TAG is not $RUNNER_IMAGES_COMMIT"; exit 1; }
  # Packer uploads each script and makes it executable; git has most without the bit.
  chmod +x "$TPL"/scripts/build/*.sh
  STEP=template
  diff <(grep -o 'scripts/build/[A-Za-z0-9._-]*' "$TEMPLATE" | sed 's|.*/||') \
    <(printf '%s\n' "${SCRIPTS[@]}" "${MAIN[@]}" "${LATE[@]}") \
    || { say "the template's scripts are not these (above: < template, > ours); update runner-images.sh"; exit 1; }

  run root "mkdir $IMAGE_FOLDER && chmod 777 $IMAGE_FOLDER"
  # The template's file provisioners: copies into the image folder.
  cp -r "$TPL/scripts/helpers" "$HELPERS"
  run root "$TPL/scripts/build/configure-apt-mock.sh"
  for s in install-ms-repos.sh configure-apt-sources.sh configure-apt.sh; do
    run root "$TPL/scripts/build/$s" "$H" "$D" "APT_SNAPSHOT_TIMESTAMP="
  done
  run root "$TPL/scripts/build/configure-limits.sh"
  cp -r "$TPL/scripts/build" "$INSTALLERS"
  chmod +x "$INSTALLERS"/*.sh
  patches
  cp -r "$TPL/assets/post-gen" "$TPL/scripts/tests" "$TPL/scripts/docs-gen" "$IMAGE_FOLDER/"
  cp -r "$SRC/helpers/software-report-base" "$IMAGE_FOLDER/docs-gen/"
  cp "$TPL/toolsets/toolset-2404.json" "$INSTALLERS/toolset.json"
  run root "mv $IMAGE_FOLDER/docs-gen $IMAGE_FOLDER/SoftwareReport && mv $IMAGE_FOLDER/post-gen $IMAGE_FOLDER/post-generation"
  run root "$(b configure-image-data.sh)" "$H" "IMAGE_VERSION=$IMAGE_VERSION" "IMAGEDATA_FILE=$IMAGEDATA_FILE"
  run root "$(b configure-environment.sh)" "IMAGE_VERSION=$IMAGE_VERSION" "IMAGE_OS=$IMAGE_OS" "$H"
  run root "$(b install-apt-vital.sh)" "$D" "$H" "$I"
  run root "$(b install-powershell.sh)" "$H" "$I"
  run pwsh "$(b Install-PowerShellModules.ps1)" "$H" "$I"
  run pwsh "$(b Install-PowerShellAzModules.ps1)" "$H" "$I"
  for s in "${MAIN[@]}"; do run root "$(b "$s")" "$H" "$I" "$D"; done
  run root "$(b install-docker.sh)" "$H" "$I"
  run pwsh "$(b Install-Toolset.ps1)" "$H" "$I"
  run pwsh "$(b Configure-Toolset.ps1)" "$H" "$I"
  run root "$(b install-pipx-packages.sh)" "$H" "$I"
  run user "$(b install-homebrew.sh)" "$H" "$D" "$I"
  run root "$(b configure-snap.sh)" "$H"
  run root "$(b list-dpkg.sh)"
  # The template reboots here; the second boot runs phase 2.
  STEP=reboot
  systemctl enable oc-ci-golden-install.service
  df -h /
  say OC-CI-GOLDEN-PHASE1-OK
  exit 0
fi

# Phase 2, after the reboot. The template pauses 5 minutes before cleanup.sh.
STEP=pause
say OC-CI-GOLDEN-PHASE2
systemctl disable oc-ci-golden-install.service
sleep 300
run root "$(b cleanup.sh)"
tests=passed
run user "pwsh -File $IMAGE_FOLDER/SoftwareReport/Generate-SoftwareReport.ps1 -OutputDirectory $IMAGE_FOLDER" \
  "IMAGE_VERSION=$IMAGE_VERSION" "$I"
# The template fails the image on a failed test; build.sh records it (disk.json "tests")
# and the workflow refuses to push it, so the rest of the build is still there to read.
run user "pwsh -File $IMAGE_FOLDER/tests/RunAll-Tests.ps1 -OutputDirectory $IMAGE_FOLDER" \
  "IMAGE_VERSION=$IMAGE_VERSION" "$I" || { tests=failed; say "TESTS FAILED"; tail -n 80 "$LOG" > /dev/console || true; }
run root "$(b configure-system.sh)" "HELPER_SCRIPT_FOLDER=$HELPERS" "$I" "IMAGE_FOLDER=$IMAGE_FOLDER"
run root "$(b post-build-validation.sh)" "$H"
sync

# GitHub's deprovisioning (waagent -deprovision+user: the build user goes) and
# provisioning (its runner user, from /etc/skel; /opt/post-generation run for it).
STEP=runner-user
say "user runner"
# What its steps left running (a daemon one started, as user packer) goes first.
ps -u "$BUILD_USER" -o pid=,args= || true
pkill -KILL -u "$BUILD_USER" || true
for _ in $(seq 30); do pgrep -u "$BUILD_USER" >/dev/null || break; sleep 1; done
userdel -r "$BUILD_USER" 2>/dev/null || userdel "$BUILD_USER"
rm -f "/etc/sudoers.d/90-cloud-init-users"
groupadd -g 1001 runner
useradd -m -u 1001 -g runner -G adm,users,systemd-journal,docker -s /bin/bash runner
printf 'runner ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/runner
chmod 0440 /etc/sudoers.d/runner
# Both read the last line of /etc/passwd: runner.
[[ "$(tail -1 /etc/passwd | cut -d: -f1)" == runner ]]
for s in /opt/post-generation/*.sh; do STEP="post-generation/$(basename "$s")"; say "$STEP"; bash "$s"; done

STEP=clean
say "cleaning the base for the layer's boot"
for t in shellcheck docker git jq node python3 pwsh gh az aws kubectl; do command -v "$t" >/dev/null || { say "no $t"; exit 1; }; done
printf 'OC-CI-GOLDEN-DOCKER=%s\nOC-CI-GOLDEN-TESTS=%s\n' "$(docker --version)" "$tests" > /dev/console
df -h / > /dev/console
apt-get clean
rm -rf "$SRC" /tmp/* /root/.cache /etc/oc-ci-golden.env /usr/local/sbin/oc-ci-golden-install \
  /etc/systemd/system/oc-ci-golden-install.service
truncate -s0 /etc/machine-id
# cloud-init stays on, as on a fresh instance: the layer's boot is its next, with the layer's seed.
cloud-init clean --logs
# Freed blocks back to the disk (the VMM punches holes in the qcow2): a smaller file to ship.
fstrim -av || true
sync
say OC-CI-GOLDEN-BASE-OK
