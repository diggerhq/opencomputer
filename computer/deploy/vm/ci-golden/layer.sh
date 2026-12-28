#!/bin/bash
# Our layer of the golden disk (work 168), inside the VM build.sh --layer boots
# on the base disk (base/: GitHub's ubuntu-24.04 runner image, user runner):
# the Actions runner in /opt/runner, the guest agent and its service, apt's
# timers off, cloud-init off; it powers off (its service's ExecStopPost). Minutes,
# where the base takes hours: a change here, to build.sh or to the guest agent
# builds a new layer on the same base.
#
# It writes to a qcow2 overlay of the base, so no fstrim: what it frees stays in
# the overlay (small), and a discard there would only add clusters.
#
# Settings: /etc/oc-ci-golden.env (build.sh writes it): RUNNER_VERSION,
# RUNNER_SHA256 (may be empty).
# Output: /var/log/oc-ci-golden/layer.log; the console gets one line per step,
# the log's last 300 lines when one fails, and OC-CI-GOLDEN-LAYER-OK when done.
set -Eeuo pipefail

# shellcheck source=/dev/null
. /etc/oc-ci-golden.env
LOG=/var/log/oc-ci-golden/layer.log
STEP=start

cd /
install -d -m 0755 "$(dirname "$LOG")"
exec >>"$LOG" 2>&1 </dev/null
export DEBIAN_FRONTEND=noninteractive
say() { printf 'OC-CI-GOLDEN %s %s\n' "$(date -u +%T)" "$*" > /dev/console; echo "== $*"; }
on_exit() { local rc=$?; [[ $rc == 0 ]] || { say "FAILED at $STEP; the end of $LOG:"; tail -n 300 "$LOG" > /dev/console || true; }; }
trap on_exit EXIT

STEP=base
id -nG runner | grep -qw docker || { say "the base has no user runner in group docker"; exit 1; }

STEP=actions-runner
say "actions/runner $RUNNER_VERSION in /opt/runner"
tgz="actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"
curl -fsSL --retry 8 --retry-delay 3 --retry-all-errors --connect-timeout 20 -o "/tmp/$tgz" \
  "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/$tgz"
if [[ -n ${RUNNER_SHA256:-} ]]; then echo "$RUNNER_SHA256  /tmp/$tgz" | sha256sum -c; fi
rm -rf /opt/runner; install -d /opt/runner
tar -xzf "/tmp/$tgz" -C /opt/runner
rm -f "/tmp/$tgz"
# GitHub's image has the runner's libraries; installdependencies.sh (an apt-get
# update and install, written into the layer) only when the runner cannot start.
if ! /opt/runner/bin/Runner.Listener --version; then /opt/runner/bin/installdependencies.sh; fi
chown -R runner:runner /opt/runner

STEP=ours
say "guest agent; timers off; deprovision"
systemctl enable oc-ci-guest.service docker.service
for u in apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service motd-news.timer; do
  systemctl disable --now "$u" 2>/dev/null || true
done
printf 'OC-CI-GOLDEN-RUNNER=%s\n' "$(/opt/runner/bin/Runner.Listener --version)" > /dev/console
rm -rf /tmp/* /root/.cache /etc/oc-ci-golden.env /usr/local/sbin/oc-ci-golden-layer \
  /etc/systemd/system/oc-ci-golden-layer.service
touch /etc/cloud/cloud-init.disabled
truncate -s0 /etc/machine-id
cloud-init clean --logs
sync
say OC-CI-GOLDEN-LAYER-OK
