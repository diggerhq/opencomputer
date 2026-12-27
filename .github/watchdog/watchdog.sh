#!/usr/bin/env bash
# The steps of .github/workflows/watchdog.yml, which says what they are for:
#
#   arm    refuse unless production answers, main has been quiet, and the pull request is open
#   wait   until the pull request merges; remember the merge and what main was before it
#   guard  probe production; when it stays down, and this merge can be why, put main back
#
# In doubt it does not revert: failing to is bad, undoing a healthy merge is worse.
#
# Needs git, gh and jq, a checkout whose `origin` may be pushed to, and GH_TOKEN,
# GH_REPO, PR. The rest has defaults; a rehearsal sets them to probe something
# else and to revert on a scratch branch.
# shellcheck disable=SC2153,SC2317  # MERGE, BEFORE and MERGED_AT come from the wait step
set -euo pipefail

BRANCH=${BRANCH:-main}
APP=${APP:-https://app.opencomputer.dev}
AGENTS=${AGENTS:-https://managedagents.opencomputer.dev}
# Somebody else's site on the same network as ours. When it does not answer
# either, the trouble is the runner's or the network's, not the merge's.
CONTROL=${CONTROL:-https://www.cloudflare.com/cdn-cgi/trace}
EVERY=${EVERY:-20}                  # seconds from one round to the next
FAILS=${FAILS:-15}                  # rounds down in a row that count as an outage: 5 minutes
QUIET_FOR=${QUIET_FOR:-1800}        # main unchanged this long before arming: earlier deploys are done
MERGE_WITHIN=${MERGE_WITHIN:-3600}
DEPLOY_BEGINS=${DEPLOY_BEGINS:-60}  # no deploy changes production sooner after its merge
WATCH_FOR=${WATCH_FOR:-3600}        # from the merge
RECOVER_WITHIN=${RECOVER_WITHIN:-2700}
DEPLOY_EVERY=${DEPLOY_EVERY:-180}
TMP=${RUNNER_TEMP:-$(mktemp -d)}
RUN="${GITHUB_SERVER_URL:-https://github.com}/$GH_REPO/actions/runs/${GITHUB_RUN_ID:-0}"

say() { echo "$(date -u +%H:%M:%S) $*"; }
note() { say "$*"; echo "- $(date -u +%H:%M:%S) UTC: $*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
die() { note "$*"; echo "::error::$*"; exit 1; }
keep() { echo "$1=$2" >> "${GITHUB_ENV:-/dev/null}"; }
now() { date +%s; }

# retry <command>: up to five times, a little longer apart each time. Prints
# only what the try that worked printed.
retry() {
  local i out
  for i in 1 2 3 4 5; do
    if out=$("$@"); then [ -z "$out" ] || printf '%s\n' "$out"; return 0; fi
    [ "$i" = 5 ] || sleep $((i * 3))
  done
  return 1
}

# tell <title> <text>: an issue; prints its URL. Failing to tell never stops the rest.
tell() { retry gh issue create --title "$1" --body "$2"$'\n\n'"$RUN" || true; }

# For when the merge is in and this run will not revert it: says so where a person looks.
stand_down() {
  tell "Watchdog: $1" "$2"$'\n\n'"**Nothing was reverted.** It needs a person." > /dev/null
  die "Not reverted, $1: $2"
}

# probe <name> <status wanted> <text wanted in the body> <curl arguments>
# No answer or a 5xx is "down". Any other answer than the one wanted is "wrong":
# something runs and answers, so a page or an error was changed. That never reverts.
probe() {
  local name=$1 status=$2 text=$3 got; shift 3
  got=$(curl -sS -m 10 -o "$TMP/$name.body" -w '%{http_code}' "$@" 2>/dev/null) || got="no answer"
  case $got in
    "no answer" | 5??) echo "$name: $got" > "$TMP/$name.down" ;;
    "$status") grep -qF "$text" "$TMP/$name.body" || echo "$name: $got, another body" > "$TMP/$name.wrong" ;;
    *) echo "$name: $got" > "$TMP/$name.wrong" ;;
  esac
}

# One round. Sets DOWN and WRONG to what is, empty when nothing is, and ONLINE to
# whether the control site answered in the same round.
#   edge, agents  the two public services run
#   page          the web app is served
#   database      a made-up key, new each time so that no cache answers; only a key
#                 that starts with osb_ is looked up in the database
#   objects       a made-up connect code: looking it up starts a computer's object
#                 and reads its storage
round() {
  rm -f "$TMP"/*.down "$TMP"/*.wrong "$TMP"/*.body
  probe edge 200 '"ok":true' "$APP/health" &
  probe agents 200 '"ok":true' "$AGENTS/health" &
  probe page 200 '<title>OpenComputer</title>' "$APP/" &
  probe database 401 '"unauthenticated"' -H "X-API-Key: osb_watchdog$RANDOM$RANDOM$RANDOM" \
    "$APP/api/managed-agents/computer/me" &
  probe objects 401 '"computer_connect_code_invalid"' -H 'Content-Type: application/json' \
    -d '{"code":"oc_0000000000000000","provider":"claude"}' \
    "$AGENTS/v1/computer/agent/connect" &
  probe control 200 '' "$CONTROL" &
  wait
  ONLINE=yes
  if [ -e "$TMP/control.down" ]; then ONLINE=no; fi
  rm -f "$TMP"/control.*
  DOWN=$(found down)
  WRONG=$(found wrong)
}
found() { find "$TMP" -maxdepth 1 -name "*.$1" -exec cat {} + | sort | paste -sd ';' | sed 's/;/; /g'; }

# The pushes to the branch, latest first, as GitHub recorded them.
pushes() { gh api "repos/$GH_REPO/activity?ref=refs/heads/$BRANCH&per_page=30"; }

arm() {
  [[ $PR =~ ^[0-9]+$ ]] || die "Not armed: \"$PR\" is not a pull request number."
  local pr last tip age
  pr=$(retry gh api "repos/$GH_REPO/pulls/$PR")
  [ "$(jq -r .base.ref <<<"$pr")" = "$BRANCH" ] || die "Not armed: #$PR does not merge into $BRANCH."
  [ "$(jq -r .state <<<"$pr")" = open ] || die "Not armed: #$PR is not open. Arm before merging."
  last=$(retry pushes | jq '.[0]')
  tip=$(retry git ls-remote origin "refs/heads/$BRANCH" | cut -f1)
  if [ -z "$tip" ] || [ "$(jq -r .after <<<"$last")" != "$tip" ]; then
    die "Not armed: GitHub does not say when $BRANCH last changed."
  fi
  age=$(($(now) - $(date -d "$(jq -r .timestamp <<<"$last")" +%s)))
  [ "$age" -ge "$QUIET_FOR" ] ||
    die "Not armed: $BRANCH changed $((age / 60)) minutes ago and may still be deploying. Arm again in $(((QUIET_FOR - age) / 60 + 1)) minutes."
  round
  [ -z "$DOWN" ] || die "Not armed: production does not answer ($DOWN)."
  [ -z "$WRONG" ] || die "Not armed: production answers, but not as this script expects ($WRONG)."
  keep ARMED_AT "$tip"
  note "Armed for #$PR on ${tip:0:9}. Production answers every check. Waiting up to $((MERGE_WITHIN / 60)) minutes for the merge."
}

wait_for_merge() {
  local end=$((SECONDS + MERGE_WITHIN)) pr merge push="" before
  while :; do
    if pr=$(gh api "repos/$GH_REPO/pulls/$PR"); then
      [ "$(jq -r .merged <<<"$pr")" != true ] || break
      if [ "$(jq -r .state <<<"$pr")" = closed ]; then note "#$PR was closed without a merge. Nothing to guard."; return; fi
    fi
    [ $SECONDS -lt $end ] || die "#$PR did not merge in time. Disarmed: arm again before merging."
    sleep 10
  done

  # First of all, before a deploy can have changed anything.
  for _ in 1 2 3; do
    round
    [ -n "$DOWN" ] || break
    sleep 3
  done
  [ -z "$DOWN" ] || stand_down "not guarding #$PR" "production was already failing when it merged ($DOWN)."

  merge=$(jq -r .merge_commit_sha <<<"$pr")
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    push=$(pushes | jq -c --arg m "$merge" '[.[] | select(.after == $m)][0] // empty') || push=""
    [ -z "$push" ] || break
    sleep 5
  done
  [ -n "$push" ] ||
    stand_down "not guarding #$PR" "GitHub does not say what $BRANCH was before ${merge:0:9}, so there is nothing sure to go back to."
  before=$(jq -r .before <<<"$push")
  [ "$before" = "$ARMED_AT" ] ||
    stand_down "not guarding #$PR" "$BRANCH changed between arming and this merge, so an outage could be the other change's."
  retry git fetch -q origin "$BRANCH" || stand_down "not guarding #$PR" "the merge could not be fetched from GitHub."
  keep MERGE "$merge"
  keep BEFORE "$before"
  keep MERGED_AT "$(date -d "$(jq -r .timestamp <<<"$push")" +%s)"
  note "#$PR merged as ${merge:0:9}, on ${before:0:9}. Watching production until $((WATCH_FOR / 60)) minutes after the merge."
}

guard() {
  if [ -z "${MERGE:-}" ]; then return; fi
  local end=$((MERGED_AT + WATCH_FOR)) down=0 since=0 wrong=0 at
  # Past the end only to settle an outage that has begun.
  while [ "$(now)" -lt $end ] || [ $down -gt 0 ]; do
    at=$(now)
    round
    if [ -z "$DOWN" ]; then
      [ $down -eq 0 ] || say "answers again after $down rounds"
      down=0
    elif [ $ONLINE = no ]; then
      say "not counted, the control site does not answer either: $DOWN"
    else
      [ $down -gt 0 ] || since=$at
      down=$((down + 1))
      say "down, $down of $FAILS: $DOWN"
      if [ $down -ge "$FAILS" ]; then
        [ "$since" -ge $((MERGED_AT + DEPLOY_BEGINS)) ] ||
          stand_down "production is down" "it went down before #$PR could have been deployed ($DOWN)."
        recover "$DOWN"
      fi
    fi
    if [ -z "$WRONG" ]; then
      wrong=0
    else
      wrong=$((wrong + 1))
      say "unexpected: $WRONG"
      if [ $wrong -eq "$FAILS" ]; then
        note "Production answers, but not as expected ($WRONG). Not reverted."
        tell "Watchdog: production answers differently after #$PR" \
          "Since #$PR (${MERGE}) merged, production answers, but not as the watchdog expects: $WRONG."$'\n\n'"**Nothing was reverted.** If the change is meant, update \`round\` in \`.github/watchdog/watchdog.sh\`, or the watchdog will not arm again."
      fi
    fi
    at=$((at + EVERY - $(now)))
    [ $at -le 0 ] || sleep $at
  done
  note "Production answered to the end. #$PR stays."
}

# main as it was before the merge, as one new commit on the merge. The token may
# not change workflow files, so those stay as the merge left them: they deploy nothing.
revert_commit() {
  local index="$TMP/revert.index" tree
  export GIT_INDEX_FILE=$index
  rm -f "$index"
  git read-tree "$BEFORE" || return 1
  git rm -rfq --cached --ignore-unmatch .github/workflows || return 1
  if git rev-parse -q --verify "$MERGE:.github/workflows" >/dev/null; then
    git read-tree --prefix=.github/workflows/ "$MERGE:.github/workflows" || return 1
  fi
  tree=$(git write-tree) || return 1
  unset GIT_INDEX_FILE
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit-tree "$tree" -p "$MERGE" -m "Revert #$PR: production stopped answering after it" \
    -m "This reverts ${MERGE}, by the watchdog: $RUN"
}

# Lands only while the merge is still the tip: the push is not forced, so GitHub
# refuses it if anything else has landed.
push_revert() {
  local commit=$1 way tip branch="fix/watchdog-revert-$PR-${GITHUB_RUN_ID:-0}"
  for way in push push push pr pr; do
    if git fetch -q origin "$BRANCH"; then
      tip=$(git rev-parse FETCH_HEAD)
      # In already: the last try did land, whatever it said.
      if git merge-base --is-ancestor "$commit" "$tip"; then return 0; fi
      if [ "$tip" != "$MERGE" ]; then echo "$BRANCH has moved on to ${tip:0:9}"; return 1; fi
      if [ $way = push ]; then
        if git push -q origin "$commit:refs/heads/$BRANCH" >&2; then return 0; fi
      # Should a direct push be refused, a merged pull request is the other way in.
      # Something may land in the seconds since the look at the tip; the merge then
      # still takes back this one change only.
      else
        git push -q origin "$commit:refs/heads/$branch" >&2 || true
        gh pr create --base "$BRANCH" --head "$branch" --title "Revert #$PR" --body "By the watchdog: $RUN" >&2 || true
        if gh pr merge "$branch" --merge --match-head-commit "$commit" >&2; then return 0; fi
      fi
    fi
    sleep 5
  done
  echo "GitHub refused the push and the pull request (see the run)"
  return 1
}

# A push with this workflow's token starts no CI, and CI on main is what gets main
# deployed at once rather than within half an hour. A passing re-run of an earlier
# push's CI does the same. Which run it is does not matter, not even the reverted
# merge's own: it is only the signal. What is deployed is main's tip at that moment,
# never the re-run's commit. (Seen in the rehearsal of #1639: CI of eed0468de was
# re-run, and it was the tip, 63d4f6498, that was looked at.)
start_deploy() {
  local ci run
  for ci in api-edge.yml computer.yml web.yml; do
    run=$(gh run list -w "$ci" -b main -e push -s success -L 1 --json databaseId -q '.[0].databaseId') || continue
    if [ -n "$run" ] && gh run rerun "$run"; then say "asked for a deploy: re-running $ci, run $run"; return; fi
  done
  say "no CI run could be started again; main is looked at anyway within half an hour"
}

recover() {
  local failed=$1 commit why issue end next ok=0
  note "Production is down: $FAILS rounds in a row ($failed), while the control site answers."
  if git diff --quiet "$BEFORE" "$MERGE" -- . ':!.github/workflows'; then why="#$PR changed only workflow files, so it did not cause this"
  elif ! commit=$(revert_commit); then why="the revert could not be made (see the run)"
  elif why=$(push_revert "$commit"); then why=""; fi
  [ -z "$why" ] ||
    stand_down "production is down after #$PR" "production stopped answering after #$PR (${MERGE}) merged ($failed), and $why."
  note "Reverted #$PR on $BRANCH as ${commit:0:9}."
  issue=$(tell "Reverted #$PR: production stopped answering after it" \
    "Production stopped answering after #$PR (${MERGE}) merged: $failed."$'\n\n'"The watchdog reverted it on \`$BRANCH\` in $commit and is waiting for that to deploy. Workflow files and database migrations are not undone.")

  end=$((SECONDS + RECOVER_WITHIN)); next=$SECONDS
  while [ $SECONDS -lt $end ]; do
    # Again and again: while an earlier deploy still runs, a signal can go unheard.
    if [ $SECONDS -ge $next ]; then start_deploy; next=$((SECONDS + DEPLOY_EVERY)); fi
    sleep "$EVERY"
    round
    if [ -z "$DOWN" ]; then ok=$((ok + 1)); else ok=0; say "still down: $DOWN"; fi
    if [ $ok -ge 3 ]; then
      [ -z "$issue" ] || retry gh issue comment "$issue" --body "Production answers again." || true
      die "Production answers again. #$PR took it down and was reverted."
    fi
  done
  [ -z "$issue" ] || retry gh issue comment "$issue" --body "Still down $((RECOVER_WITHIN / 60)) minutes after the revert: $DOWN. It needs a person." || true
  die "Reverted #$PR, but production is still down: $DOWN."
}

case ${1:-} in
  arm) arm ;;
  wait) wait_for_merge ;;
  guard) guard ;;
  *) echo "usage: $0 arm|wait|guard" >&2; exit 2 ;;
esac
