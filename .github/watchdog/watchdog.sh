#!/usr/bin/env bash
# The steps of .github/workflows/watchdog.yml, which says what they are for:
#
#   arm    refuse unless production answers now and the pull request can still merge
#   wait   until the pull request merges; remember the merge and what main was before it
#   guard  probe production; after FAILS failed rounds in a row, put main back
#
# Needs git, gh and jq, a checkout whose `origin` may be pushed to, and GH_TOKEN,
# GH_REPO, PR. The rest has defaults; a rehearsal sets them to probe something
# else and to revert on a scratch branch.
# shellcheck disable=SC2153,SC2317  # MERGE and BEFORE come from the wait step
set -euo pipefail

BRANCH=${BRANCH:-main}
APP=${APP:-https://app.opencomputer.dev}
AGENTS=${AGENTS:-https://managedagents.opencomputer.dev}
EVERY=${EVERY:-20}               # seconds between rounds
FAILS=${FAILS:-5}                # failed rounds in a row that mean "down"
MERGE_WITHIN=${MERGE_WITHIN:-3600}
WATCH_FOR=${WATCH_FOR:-1800}
RECOVER_WITHIN=${RECOVER_WITHIN:-2700}
DEPLOY_EVERY=${DEPLOY_EVERY:-180}
TMP=${RUNNER_TEMP:-$(mktemp -d)}

say() { echo "$(date -u +%H:%M:%S) $*"; }
note() { say "$*"; echo "- $(date -u +%H:%M:%S) UTC: $*" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
die() { note "$*"; echo "::error::$*"; exit 1; }
keep() { echo "$1=$2" >> "${GITHUB_ENV:-/dev/null}"; }

# probe <name> <status wanted> <text wanted in the body> <curl arguments>
probe() {
  local name=$1 status=$2 text=$3 got; shift 3
  got=$(curl -sS -m 10 -o "$TMP/$name.body" -w '%{http_code}' "$@" 2>"$TMP/$name.err") || got="no answer"
  if [ "$got" != "$status" ]; then echo "$name: $got"
  elif ! grep -qF "$text" "$TMP/$name.body"; then echo "$name: $got with the wrong body"; fi
}

# One round. Prints what failed, nothing when production answers.
#   edge, agents  the two Workers run
#   page          the web app is served
#   database      a key nobody has (new each time: no cache) is looked up in D1
#   objects       a connect code nobody has: starts a Computer Durable Object, whose
#                 constructor creates its tables, and reads one. It writes nothing.
round() {
  rm -f "$TMP"/*.failed
  probe edge 200 '"ok":true' "$APP/health" > "$TMP/edge.failed" &
  probe agents 200 '"ok":true' "$AGENTS/health" > "$TMP/agents.failed" &
  probe page 200 '<title>OpenComputer</title>' "$APP/" > "$TMP/page.failed" &
  probe database 401 '"unauthenticated"' -H "X-API-Key: watchdog-$RANDOM$RANDOM" \
    "$APP/api/managed-agents/computer/me" > "$TMP/database.failed" &
  probe objects 401 '"computer_connect_code_invalid"' -H 'Content-Type: application/json' \
    -d '{"code":"oc_0000000000000000","provider":"claude"}' \
    "$AGENTS/v1/computer/agent/connect" > "$TMP/objects.failed" &
  wait
  cat "$TMP"/*.failed | paste -sd ';' | sed 's/;/; /g'
}

arm() {
  [[ $PR =~ ^[0-9]+$ ]] || die "Not armed: \"$PR\" is not a pull request number."
  local pr failed
  pr=$(gh api "repos/$GH_REPO/pulls/$PR")
  [ "$(jq -r .base.ref <<<"$pr")" = "$BRANCH" ] || die "Not armed: #$PR does not merge into $BRANCH."
  [ "$(jq -r .state <<<"$pr")" = open ] || die "Not armed: #$PR is not open. Arm before merging."
  failed=$(round)
  [ -z "$failed" ] || die "Not armed: production does not answer as it should now ($failed)."
  note "Armed for #$PR. Production answers every check. Waiting up to $((MERGE_WITHIN / 60)) minutes for the merge."
}

wait_for_merge() {
  local end=$((SECONDS + MERGE_WITHIN)) pr merge before=""
  while :; do
    if pr=$(gh api "repos/$GH_REPO/pulls/$PR"); then
      [ "$(jq -r .merged <<<"$pr")" != true ] || break
      if [ "$(jq -r .state <<<"$pr")" = closed ]; then note "#$PR was closed without a merge. Nothing to guard."; return; fi
    fi
    [ $SECONDS -lt $end ] || die "#$PR did not merge in time. Disarmed: arm again before merging."
    sleep 10
  done
  merge=$(jq -r .merge_commit_sha <<<"$pr")
  # What the branch was before: the parent, except that a rebase merge adds several commits.
  for _ in 1 2 3 4 5 6; do
    before=$(gh api "repos/$GH_REPO/activity?ref=refs/heads/$BRANCH&per_page=30" \
      | jq -r --arg m "$merge" '[.[] | select(.after == $m) | .before][0] // empty') || before=""
    [ -z "$before" ] || break
    sleep 5
  done
  git fetch -q origin "$BRANCH"
  if [ -z "$before" ]; then before=$(git rev-parse "$merge^1"); note "GitHub has no record of the push: taking the merge's parent as what was before."; fi
  git merge-base --is-ancestor "$before" "$merge" || die "$before is not before $merge. Not guarding #$PR."
  keep MERGE "$merge"
  keep BEFORE "$before"
  note "#$PR merged as ${merge:0:9}, on ${before:0:9}. Watching production for $((WATCH_FOR / 60)) minutes."
}

guard() {
  if [ -z "${MERGE:-}" ]; then return; fi
  local end=$((SECONDS + WATCH_FOR)) row=0 failed
  while [ $SECONDS -lt $end ]; do
    failed=$(round)
    if [ -z "$failed" ]; then
      [ $row -eq 0 ] || say "answers again after $row failed"
      row=0
    else
      row=$((row + 1)); say "failed $row of $FAILS: $failed"
      if [ $row -ge "$FAILS" ]; then recover "$failed"; return; fi
    fi
    sleep "$EVERY"
  done
  note "Production answered to the end. #$PR stays."
}

# main as it was before the merge, as one new commit on the merge. The token may
# not change workflow files, so those stay as the merge left them: they deploy nothing.
revert_commit() {
  local index="$TMP/revert.index" tree
  export GIT_INDEX_FILE=$index
  rm -f "$index"
  git read-tree "$BEFORE"
  git rm -rfq --cached --ignore-unmatch .github/workflows
  if git rev-parse -q --verify "$MERGE:.github/workflows" >/dev/null; then
    git read-tree --prefix=.github/workflows/ "$MERGE:.github/workflows"
  fi
  tree=$(git write-tree)
  unset GIT_INDEX_FILE
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit-tree "$tree" -p "$MERGE" -m "Revert #$PR: production stopped answering after it" \
    -m "This reverts ${MERGE}, by the watchdog: $RUN"
}

# Not forced, so it lands only while the merge is still the tip.
push_revert() {
  local tip commit=$1 how
  for how in push push push pr pr; do
    tip=$(git ls-remote origin "refs/heads/$BRANCH" | cut -f1) || tip=""
    if [ "$tip" = "$commit" ]; then return 0; fi
    if [ -n "$tip" ] && [ "$tip" != "$MERGE" ]; then echo "$BRANCH has moved on to ${tip:0:9}"; return 1; fi
    if [ "$how" = push ]; then
      if git push -q origin "$commit:refs/heads/$BRANCH" >&2; then return 0; fi
    # Should a direct push be refused: a merged pull request is the other way in.
    elif git push -q origin "$commit:refs/heads/fix/watchdog-revert-$PR" >&2 &&
      { gh pr create --base "$BRANCH" --head "fix/watchdog-revert-$PR" --title "Revert #$PR" --body "By the watchdog: $RUN" >&2 || true; } &&
      gh pr merge "fix/watchdog-revert-$PR" --merge >&2; then return 0
    fi
    sleep 5
  done
  echo "GitHub refused the push and the pull request (see the run)"; return 1
}

# A push with this workflow's token starts no CI, and it is CI on main that tells
# the deploy pipeline to look at main (its own clock looks only every half hour).
# A passing re-run of an earlier push's CI tells it the same. That deploys nothing
# by itself: the pipeline compares main with what runs. The quickest CI first.
start_deploy() {
  local ci run
  for ci in api-edge.yml computer.yml web.yml; do
    run=$(gh run list -w "$ci" -b main -e push -s success -L 1 --json databaseId -q '.[0].databaseId') || continue
    if [ -n "$run" ] && gh run rerun "$run"; then say "asked for a deploy: re-running $ci, run $run"; return; fi
  done
  say "no CI run could be started again; the deploy pipeline looks at main by itself within half an hour"
}

recover() {
  local failed=$1 commit why issue end next ok=0
  RUN="${GITHUB_SERVER_URL:-https://github.com}/$GH_REPO/actions/runs/${GITHUB_RUN_ID:-0}"
  note "Production is down: $FAILS rounds failed in a row ($failed)."
  if git diff --quiet "$BEFORE" "$MERGE" -- . ':!.github/workflows'; then why="#$PR changed only workflow files, so it did not cause this"
  elif ! commit=$(revert_commit); then why="the revert could not be made (see the run)"
  elif why=$(push_revert "$commit"); then why=""; fi
  if [ -n "$why" ]; then
    tell "Production is down after #$PR; not reverted" \
      "Production stopped answering after #$PR (${MERGE}) merged: $failed."$'\n\n'"**Nothing was reverted**: $why. It needs a person."$'\n\n'"$RUN" >/dev/null
    die "Not reverted: $why."
  fi
  note "Reverted #$PR on $BRANCH as ${commit:0:9}."
  issue=$(tell "Reverted #$PR: production stopped answering after it" \
    "Production stopped answering after #$PR (${MERGE}) merged: $failed."$'\n\n'"The watchdog reverted it on \`$BRANCH\` in $commit and is waiting for that to deploy. Workflow files and database migrations are not undone."$'\n\n'"$RUN")

  end=$((SECONDS + RECOVER_WITHIN)); next=$SECONDS
  while [ $SECONDS -lt $end ]; do
    # Again and again: the pipeline skips a component whose deploy is still running.
    if [ $SECONDS -ge $next ]; then start_deploy; next=$((SECONDS + DEPLOY_EVERY)); fi
    sleep "$EVERY"
    failed=$(round)
    if [ -z "$failed" ]; then ok=$((ok + 1)); else ok=0; say "still down: $failed"; fi
    if [ $ok -ge 3 ]; then
      note "Production answers again."
      [ -z "$issue" ] || gh issue comment "$issue" --body "Production answers again." || true
      die "#$PR took production down and was reverted."
    fi
  done
  [ -z "$issue" ] || gh issue comment "$issue" --body "Still down $((RECOVER_WITHIN / 60)) minutes after the revert: $failed. It needs a person." || true
  die "Reverted #$PR, but production is still down: $failed."
}

# An issue; prints its URL, or nothing: a failure to tell never stops the recovery.
tell() { gh issue create --title "$1" --body "$2" || true; }

case ${1:-} in
  arm) arm ;;
  wait) wait_for_merge ;;
  guard) guard ;;
  *) echo "usage: $0 arm|wait|guard" >&2; exit 2 ;;
esac
