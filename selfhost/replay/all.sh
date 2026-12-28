#!/bin/sh
# Every cohort three times, one after another: the run judged and the two extra replays its A/A rows come from.
# Log: $REPLAY_DIR/all.log by the caller's redirect; ends with ALL_DONE. COHORTS and TURNS override the defaults.
cd "$(dirname "$0")"; R=${REPLAY_DIR:-$HOME/replay}; export SIGNING_SECRET=standin-signing-secret
for c in ${COHORTS:-warm tools card file-small file-mid file-large new long cold}; do
  for l in 1 2 3; do
    node run.mjs "$R/rows" "$c" "${TURNS:-21}" $l | tail -1 || echo "RUN_FAILED $c $l"
  done
done
echo ALL_DONE
