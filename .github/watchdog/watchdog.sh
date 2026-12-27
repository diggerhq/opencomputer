#!/usr/bin/env bash
# The steps of .github/workflows/watchdog.yml, which says what they are for:
#
#   arm     do nothing if another run is guarding already; refuse unless production answers
#   guard   probe production; when it stays down, and what landed since BASE can be
#           why, hand over to revert
#   revert  put main back to BASE, and get that deployed
#
# Three steps, by the names Arm, Guard and Revert: a later run reads from them how
# far this one is (see `state`).
#
# In doubt it does not revert: failing to is bad, undoing healthy merges is worse.
#
# Needs git, gh and jq, a checkout whose `origin` may be pushed to, GH_TOKEN and
# GH_REPO, and what GitHub sets in every run. The rest has defaults; a rehearsal
# sets them to probe something else and to guard a scratch branch.
# shellcheck disable=SC2153  # ARMED_AT, BASE_AGE and FAILED come from the step before
set -euo pipefail

BASE=$GITHUB_SHA                    # the tip of main when the run was asked for
BRANCH=${BRANCH:-main}
APP=${APP:-https://app.opencomputer.dev}
AGENTS=${AGENTS:-https://managedagents.opencomputer.dev}
# Somebody else's site. When it does not answer either, it is not a merge's doing.
CONTROL=${CONTROL:-https://www.cloudflare.com/cdn-cgi/trace}
EVERY=${EVERY:-20}                  # seconds from one round to the next
FAILS=${FAILS:-15}                  # rounds down in a row that count as an outage: 5 minutes
WATCH_FOR=${WATCH_FOR:-3600}        # from the latest push, or the latest arming
WATCH_MAX=${WATCH_MAX:-17100}       # in all: GitHub ends a job after 6 hours, and a revert needs its time
DEPLOY_BEGINS=${DEPLOY_BEGINS:-60}  # no deploy changes production sooner after its merge
RECOVER_WITHIN=${RECOVER_WITHIN:-2700}
YOUNG=${YOUNG:-900}                 # a base younger than this when armed may be the cause itself
DEPLOY_EVERY=${DEPLOY_EVERY:-180}
LOOK_AGAIN=${LOOK_AGAIN:-30}
SETTLE_WITHIN=${SETTLE_WITHIN:-600} # for an earlier run to arm or fail to, or to end
DEPLOYS=(cloudflare-workers computer sdks/typescript services/managed-agents web)  # what production is made of
TMP=${RUNNER_TEMP:-$(mktemp -d)}
REVERTED_BY="by the watchdog: "       # in the message of every commit it makes
RUN="${GITHUB_SERVER_URL:-https://github.com}/$GH_REPO/actions/runs/$GITHUB_RUN_ID"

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

# For an outage this run will not revert: says so where a person looks, and ends.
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
#   key           a made-up key, new each time, is looked up and refused
#   connect       a made-up connect code is looked up and refused
round() {
  rm -f "$TMP"/*.down "$TMP"/*.wrong "$TMP"/*.body
  probe edge 200 '"ok":true' "$APP/health" &
  probe agents 200 '"ok":true' "$AGENTS/health" &
  probe page 200 '<title>OpenComputer</title>' "$APP/" &
  probe key 401 '"unauthenticated"' -H "X-API-Key: osb_watchdog$RANDOM$RANDOM$RANDOM" \
    "$APP/api/managed-agents/computer/me" &
  probe connect 401 '"computer_connect_code_invalid"' -H 'Content-Type: application/json' \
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

# Every run of this workflow on this branch, latest first.
runs() { gh run list -w watchdog.yml -b "$GITHUB_REF_NAME" -L 100 --json databaseId,status,headSha,createdAt,url; }

# state <run id>: how far an earlier run is, by its steps.
#   guarding   armed, and not yet decided to revert
#   reverting  taking back what landed after its base; it guards nothing any more
#   unsettled  not armed yet, or ending
#   unknown    no such steps: another version of this workflow
state() {
  gh api "repos/$GH_REPO/actions/runs/$1/jobs" | jq -r '
    (.jobs[0].steps // []) as $steps
    | def step($name): first($steps[] | select(.name == $name)) // null;
    if ($steps | length) == 0 then "unsettled"
    elif (step("Arm") and step("Guard") and step("Revert")) | not then "unknown"
    elif step("Revert").status == "in_progress" then "reverting"
    elif step("Arm").conclusion == "success" and step("Guard").status != "completed" then "guarding"
    else "unsettled" end'
}

# What the runs before this one that have not ended are doing: a line for each,
# its state, base, time of creation and URL.
others() {
  local list id rest is
  list=$(retry runs | jq -r --argjson me "$GITHUB_RUN_ID" '.[]
    | select(.status != "completed" and .databaseId < $me) | "\(.databaseId) \(.headSha[:9]) \(.createdAt) \(.url)"') || return 1
  while read -r id rest; do
    [ -n "$id" ] || continue
    is=$(retry state "$id") || return 1
    echo "$is $rest"
  done <<<"$list"
}

# Returns when no earlier run guards or will. Sets GUARDED to the line of the one
# that does. Ends this run, red, when that cannot be told: whoever started it must
# never take a run that guards nothing for a guard.
look_for_others() {
  local list line first_seen="" said="" until=$(($(now) + SETTLE_WITHIN))
  GUARDED=""
  while :; do
    list=$(others) || die "Not armed: GitHub does not say what the earlier runs are doing. Start a new run."
    if line=$(grep -m1 '^guarding ' <<<"$list"); then
      # Seen twice, some time apart: it may be ending just now, without having seen this run.
      if [ "$line" = "$first_seen" ]; then GUARDED=$line; return; fi
      first_seen=$line
    elif line=$(grep -m1 '^reverting ' <<<"$list"); then
      die "Not armed: ${line##* } is reverting right now, and guards nothing any more. Start a new run once it has ended."
    elif line=$(grep -m1 '^unknown ' <<<"$list"); then
      die "Not armed: ${line##* } has not ended, and is of another version, so whether it guards cannot be told. Start a new run once it has ended."
    elif [ -z "$list" ]; then
      return
    else
      line=$(head -1 <<<"$list")
      [ "$(now)" -lt "$until" ] || die "Not armed: ${line##* } neither armed nor ended in $((SETTLE_WITHIN / 60)) minutes. Cancel it, then start a new run."
      [ "$line" = "$said" ] || note "Waiting for ${line##* }: it has not armed yet, or is ending."
      said=$line first_seen=""
    fi
    sleep "$LOOK_AGAIN"
  done
}

arm() {
  local base created url
  [ "${GITHUB_RUN_ATTEMPT:-1}" = 1 ] ||
    die "Not armed: a re-run would guard from ${BASE:0:9}, where $BRANCH was at the first try. Start a new run."
  look_for_others
  if [ -n "$GUARDED" ]; then
    read -r _ base created url <<<"$GUARDED"
    round
    [ -z "$DOWN" ] || die "Production does not answer right now ($DOWN). $url is guarding from $base and may be about to revert. This run does nothing."
    note "Already guarded, from $base, by $url. It goes on until $((WATCH_FOR / 60)) minutes after the latest push or this arming, but not past $(date -u -d "$created + $WATCH_MAX seconds" +%H:%M) UTC. This run does nothing."
    return
  fi
  # A revert that landed since this run was started: going back to BASE would undo it.
  retry git fetch -q origin "$BRANCH" || die "Not armed: $BRANCH cannot be read."
  if [ -n "$(git log --format=%h --fixed-strings --grep="$REVERTED_BY" "$BASE..FETCH_HEAD")" ]; then
    die "Not armed: a revert by the watchdog landed on $BRANCH after this run was started, which this run would undo. Start a new run."
  fi
  # A few tries: an earlier merge may be deploying.
  for _ in 1 2 3 4 5 6; do
    round
    [ -n "$DOWN$WRONG" ] || break
    sleep "$EVERY"
  done
  [ -z "$DOWN" ] || die "Not armed: production does not answer ($DOWN)."
  [ -z "$WRONG" ] || die "Not armed: production answers, but not as this script expects ($WRONG)."
  keep ARMED_AT "$(now)"
  keep BASE_AGE $(($(now) - $(git show -s --format=%ct "$BASE")))
  note "Armed: guards everything that lands on $BRANCH after ${BASE:0:9}. Production answers every check."
}

guard() {
  if [ -z "${ARMED_AT:-}" ]; then return; fi
  local cap=$((ARMED_AT + WATCH_MAX)) end=$((ARMED_AT + WATCH_FOR))
  local tip=$BASE seen first=0 down=0 since=0 wrong=0 told=no at armed
  while :; do
    at=$(now)
    # Bounded, or a connection that hangs would end the probing without a word.
    seen=$(timeout 15 git ls-remote origin "refs/heads/$BRANCH" | cut -f1) || seen=""
    if [ -n "$seen" ] && [ "$seen" != "$tip" ]; then
      tip=$seen
      end=$((at + WATCH_FOR))
      if [ "$first" -eq 0 ]; then
        first=$at
        # When it landed, if that can be told: it may have been before this step began.
        if git fetch -q origin "$BRANCH"; then
          first=$(git log --first-parent --format=%ct "$BASE..$tip" | tail -1)
        fi
      fi
      note "$BRANCH is now ${tip:0:9}. Watching until $(date -u -d "@$((end < cap ? end : cap))" +%H:%M) UTC, or longer if more lands."
    fi
    # Past the end only to settle an outage that has begun.
    if [ $down -eq 0 ]; then
      if [ "$at" -ge $end ] && [ "$at" -lt $cap ]; then
        # Whoever armed again was told that this run goes on.
        armed=$(retry runs | jq -r '.[0].createdAt') || armed=""
        [ -z "$armed" ] || armed=$(($(date -d "$armed" +%s) + WATCH_FOR))
        end=$((${armed:-0} > end ? armed : end))
      fi
      if [ "$at" -ge $end ] || [ "$at" -ge $cap ]; then break; fi
    fi
    round
    if [ -z "$DOWN" ]; then
      [ $down -eq 0 ] || say "answers again after $down rounds"
      down=0
    elif [ $ONLINE = no ]; then
      say "not counted, and the count starts again, the control site does not answer either: $DOWN"
      down=0
    else
      if [ $down -eq 0 ]; then
        since=$at
        say "Production does not answer. After $FAILS rounds like this one, everything on $BRANCH after ${BASE:0:9} is reverted, a fix that lands meanwhile included. Cancel this run to stop it."
      fi
      down=$((down + 1))
      say "down, $down of $FAILS: $DOWN"
      if [ $down -ge "$FAILS" ]; then
        note "Production is down: $FAILS rounds in a row ($DOWN), while the control site answers."
        if [ "$first" -eq 0 ]; then
          stand_down "production is down" "nothing landed on $BRANCH since ${BASE:0:9}, where this run began ($DOWN).$(young)"
        elif [ "$since" -lt $((first + DEPLOY_BEGINS)) ]; then
          stand_down "production is down" "it went down before anything that landed after ${BASE:0:9} could have been deployed ($DOWN).$(young)"
        fi
        keep FAILED "$DOWN"
        return
      fi
    fi
    if [ -z "$WRONG" ]; then
      wrong=0
    else
      wrong=$((wrong + 1))
      say "unexpected: $WRONG"
      if [ $wrong -ge "$FAILS" ] && [ $told = no ]; then
        told=yes
        note "Production answers, but not as expected ($WRONG). Not reverted."
        tell "Watchdog: production answers differently" \
          "Production answers, but not as the watchdog expects: $WRONG. Since it was armed, \`$BRANCH\` went from $BASE to $tip."$'\n\n'"**Nothing was reverted.** If the change is meant, update \`round\` in \`.github/watchdog/watchdog.sh\`, or the watchdog will not arm again."
      fi
    fi
    at=$((at + EVERY - $(now)))
    [ $at -le 0 ] || sleep $at
  done
  [ $end -le $cap ] ||
    die "Disarmed at the limit of $((WATCH_MAX / 60)) minutes, before the latest push or arming was $((WATCH_FOR / 60)) minutes old. Production answers. Arm again."
  if [ "$first" -eq 0 ]; then note "Production answered to the end. Nothing landed."
  else note "Production answered to the end. Everything from ${BASE:0:9} to ${tip:0:9} stays."; fi
}

# Says so when BASE was so new that its own deploy may not have shown yet.
young() {
  [ "$BASE_AGE" -ge "$YOUNG" ] ||
    echo " **The cause may be ${BASE:0:9} itself, or older:** it was only $((BASE_AGE / 60)) minutes old when the watchdog was armed."
}

# What landed after BASE up to TIP, taken back newest first: one commit for each
# push, on TIP, the last of which has the files of BASE. The token may not change
# workflow files, so those stay as they are: they deploy nothing. Sets COMMIT.
make_reverts() {
  local index="$TMP/revert.index" landed tree
  COMMIT=$TIP
  for landed in $(git rev-list --first-parent "$BASE..$TIP"); do
    rm -f "$index"
    GIT_INDEX_FILE=$index git read-tree "$landed^1" || return 1
    GIT_INDEX_FILE=$index git rm -rfq --cached --ignore-unmatch .github/workflows || return 1
    if git rev-parse -q --verify "$TIP:.github/workflows" > /dev/null; then
      GIT_INDEX_FILE=$index git read-tree --prefix=.github/workflows/ "$TIP:.github/workflows" || return 1
    fi
    tree=$(GIT_INDEX_FILE=$index git write-tree) || return 1
    [ "$tree" != "$(git rev-parse "$COMMIT^{tree}")" ] || continue
    COMMIT=$(git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit-tree "$tree" -p "$COMMIT" -m "Revert \"$(git show -s --format=%s "$landed")\"" \
      -m "This reverts commit $landed, $REVERTED_BY$RUN") || return 1
  done
  git diff --quiet "$BASE" "$COMMIT" -- . ':!.github/workflows'
}

# The workflow files that stay changed although a file they seem to use is reverted.
orphans() {
  local workflow file dir
  while read -r workflow; do
    while read -r file; do
      dir=$(dirname "$file")
      if git show "$TIP:$workflow" | grep -F -e "$(basename "$file")" -e "$([ "$dir" = . ] && echo "$file" || echo "$dir")" > /dev/null; then
        echo "- \`$workflow\` (\`$file\`)"
        break
      fi
    done < <(git diff --name-only --no-renames --diff-filter=d "$BASE" "$TIP" -- . ':!.github/workflows')
  done < <(git diff --name-only --no-renames --diff-filter=d "$BASE" "$TIP" -- .github/workflows)
}

describe() {
  local kept
  kept=$(orphans)
  echo "Production stopped answering: $1. The control site answered all the while."
  echo
  echo "The watchdog takes back everything that landed after $BASE, newest first:"
  echo
  # In backticks, or an @name in a subject would notify somebody.
  # shellcheck disable=SC2016
  git log --first-parent --format='%h %s' "$BASE..$TIP" | tr '`' "'" | sed -E 's/^([^ ]+) (.*)$/- \1 `\2`/'
  echo
  echo "It cannot tell which of them is the cause, or whether any is. Land the healthy ones again. Workflow files and database migrations are not undone."
  [ -z "$kept" ] || printf '\nThese workflow files stay changed while a file they seem to use is taken back, so they may fail until it lands again:\n\n%s\n' "$kept"
  [ "$BASE_AGE" -ge "$YOUNG" ] || printf '\n%s\n' "$(young)"
  printf '\n%s\n' "$RUN"
}

# Lands the revert as one pull request, or as a push should that be refused. When
# something else lands first, it is made again to take that back too. Never forced.
# Sets TIP, COMMIT and PULL; when it fails, WHY.
land() {
  local failed=$1 way now_at branch=""
  TIP="" COMMIT="" PULL="" WHY="GitHub refused the pull request and the push (see the run)"
  for way in pr pr pr push push look; do
    if git fetch -q origin "$BRANCH"; then
      now_at=$(git rev-parse FETCH_HEAD)
      # In already: the last try did land, whatever it said.
      if [ -n "$COMMIT" ] && git merge-base --is-ancestor "$COMMIT" "$now_at"; then return 0; fi
      if [ "$now_at" != "$TIP" ]; then
        [ -z "$PULL" ] || gh pr close "$PULL" --comment "$BRANCH has moved on to $now_at; another one follows." >&2 || true
        TIP=$now_at PULL="" COMMIT=""
        branch="fix/watchdog-revert-$GITHUB_RUN_ID-${TIP:0:9}"
        if ! git merge-base --is-ancestor "$BASE" "$TIP"; then WHY="${BASE:0:9} is no longer part of $BRANCH"; return 1; fi
        if git diff --quiet "$BASE" "$TIP" -- "${DEPLOYS[@]}"; then
          WHY="nothing in what $BRANCH has over ${BASE:0:9} deploys, so it cannot be the cause"
          return 1
        fi
        if ! make_reverts; then WHY="the revert could not be made (see the run)"; return 1; fi
      fi
      case $way in
        pr)
          git push -q origin "$COMMIT:refs/heads/$branch" >&2 || true
          [ -n "$PULL" ] || PULL=$(gh pr create --base "$BRANCH" --head "$branch" \
            --title "Revert everything after ${BASE:0:9}: production stopped answering" --body "$(describe "$failed")") ||
            PULL=$(gh pr view "$branch" --json url -q .url) || PULL=""
          if [ -n "$PULL" ] && gh pr merge "$PULL" --merge --match-head-commit "$COMMIT" >&2; then return 0; fi ;;
        push) if git push -q origin "$COMMIT:refs/heads/$BRANCH" >&2; then return 0; fi ;;
      esac
    fi
    sleep 5
  done
  return 1
}

# A push with this workflow's token starts no CI, and CI passing on main starts a
# deploy, so an earlier push's CI is run again. Which run does not matter, not even
# a reverted merge's own: what is deployed is main's tip, never the run's commit.
# One at a time.
RERUN=""
start_deploy() {
  local ci run status
  if [ -n "$RERUN" ]; then
    status=$(gh run view "$RERUN" --json status -q .status) || status=""
    if [ -n "$status" ] && [ "$status" != completed ]; then say "run $RERUN is still $status"; return; fi
  fi
  for ci in api-edge.yml computer.yml web.yml managed-agents.yml; do
    run=$(retry gh run list -w "$ci" -b "$BRANCH" -e push -s success -L 1 --json databaseId -q '.[0].databaseId') || continue
    if [ -n "$run" ] && gh run rerun "$run"; then
      RERUN=$run
      say "asked for a deploy: re-running $ci, run $run"
      return
    fi
  done
  say "no CI run could be started again"
}

revert() {
  local failed=$FAILED within=$RECOVER_WITHIN record began next ok=0 end
  if ! land "$failed"; then
    [ -z "$PULL" ] || WHY="$WHY. The revert is ready in $PULL"
    stand_down "production is down" "production stopped answering ($failed), and $WHY.$(young)"
  fi
  record=${PULL:-$(tell "Reverted everything after ${BASE:0:9}: production stopped answering" "$(describe "$failed")")}
  note "Reverted everything on $BRANCH after ${BASE:0:9}, up to ${TIP:0:9}: ${record:-${COMMIT:0:9}}."
  if git fetch -q origin "$BRANCH" && ! git diff --quiet "$COMMIT" FETCH_HEAD; then
    comment "$record" "Something else landed on \`$BRANCH\` in the same seconds. It stays."
  fi

  [ "$BASE_AGE" -ge "$YOUNG" ] || within=$YOUNG
  began=$SECONDS; end=$((SECONDS + within)); next=$SECONDS
  while [ $SECONDS -lt $end ]; do
    # Again and again: while an earlier deploy still runs, one can go unheard.
    if [ $SECONDS -ge $next ]; then start_deploy; next=$((SECONDS + DEPLOY_EVERY)); fi
    sleep "$EVERY"
    round
    if [ -z "$DOWN" ]; then ok=$((ok + 1)); else ok=0; say "still down: $DOWN"; fi
    if [ $ok -ge 3 ]; then
      comment "$record" "Production answers again, $(((SECONDS - began) / 60)) minutes after the revert landed."
      die "Production answers again, after everything that landed after ${BASE:0:9} was reverted."
    fi
  done
  WHY="Production is still down $((within / 60)) minutes after the revert landed: $DOWN.$(young) The watchdog stops here and takes back nothing older. It needs a person."
  comment "$record" "$WHY"
  tell "Watchdog: production is still down after the revert" "$WHY"$'\n\n'"The revert: ${record:-$COMMIT}" > /dev/null
  die "$WHY"
}

# comment <pull request or issue URL> <text>; not being able to never stops the rest.
comment() { [ -z "$1" ] || retry gh api "repos/$GH_REPO/issues/${1##*/}/comments" -f body="$2" --silent || true; }

case ${1:-} in
  arm) arm ;;
  guard) guard ;;
  revert) revert ;;
  *) echo "usage: $0 arm|guard|revert" >&2; exit 2 ;;
esac
