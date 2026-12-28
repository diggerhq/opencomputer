#!/bin/sh
# Every cohort, its three runs taking turns (run.mjs), one cohort after another.
#   GATEWAY=<the platform's address> ./all.sh > $REPLAY_DIR/all.log 2>&1
# Ends with ALL_DONE, or with RUN_FAILED <cohort> at the first cohort that did not finish: nothing after it runs.
# COHORTS and TURNS override the defaults. Between cohorts it removes the runners the last one left, so that a
# cohort does not run beside the idle runners of those before it; the host service is this machine's.
set -eu
cd "$(dirname "$0")"; R=${REPLAY_DIR:-$HOME/replay}; export SIGNING_SECRET=standin-signing-secret
export GATEWAY=${GATEWAY:-http://localhost:8080}
A="sudo -u agent env XDG_RUNTIME_DIR=/run/user/$(id -u agent)"
clear_runners() {
  sudo systemctl stop slack-presence-host
  $A sh -c 'cd /; podman ps -aq --filter name=sp-runner- | xargs -r podman rm -f' > /dev/null
  sudo systemctl start slack-presence-host
  sleep 5
}
for c in ${COHORTS:-warm tools card file new long cold}; do
  clear_runners
  node run.mjs "$R/rows" "$c" "${TURNS:-21}" || { echo "RUN_FAILED $c"; exit 1; }
done
echo ALL_DONE
