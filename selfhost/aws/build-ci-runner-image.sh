#!/usr/bin/env bash
# Builds and publishes the CI overflow runner images (work 168 PR 5) from
# computer/offload/ci-runner, one per size tier and region: <prefix>-8g, the 8 GB / 4 vCPU
# baseline (bursting to 32 GB / 16 vCPU) that every size (2x8, 4x16, 8x32) runs on; the name
# services/managed-agents/src/ci-overflow/launcher.ts runs. An unchanged build is reused.
# Prints the Worker vars to set. The platform Worker builds the same images itself; this is the
# manual fallback.
#
#   selfhost/aws/build-ci-runner-image.sh --regions LIST --bucket B --build-role-arn ARN [options]
#
#   --regions LIST        comma-separated, failover order [us-east-1]
#   --bucket B            S3 bucket for the build zip, one per region: "{region}" in B is
#                         replaced with each region (the image build reads it in-region)
#   --build-role-arn ARN  the role the image build assumes to read the zip
#   --prefix P            image name prefix [oc-ci-runner]
#   --tiers LIST          tier:baseline MiB [8g:8192]
#   --base-image-arn ARN  provider-managed base image [the only one listed]
#   --runner-base IMAGE   the Dockerfile's FROM (ARG BASE) [its pinned default, the CI golden's
#                         image]; e.g. another golden's, under another --prefix:
#                         ghcr.io/diggerhq/oc-ci-runner:<tag>@sha256:<digest>
#   --dry-run             print the aws commands instead of running them
#
# Needs an AWS CLI recent enough to know the runner image commands. Run it only with the account the Worker's
# CI_OVERFLOW_AWS_ACCOUNT_ID names.

set -euo pipefail

# Wire names.
CLI_SERVICE=lambda-microvms
ARN_SERVICE=lambda
INSTANCE=microvm
IMAGE=microvm-image

log()  { printf '==> %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
usage() { sed -n '/^#   selfhost/,/^#$/p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$REPO_ROOT/computer/offload/ci-runner"
FILES=(Dockerfile entrypoint.sh agent.mjs)
# A base of tens of GB (the CI golden's) takes a while to pull and snapshot.
POLL_SECONDS=15 POLL_LIMIT_SECONDS=$((90 * 60))

REGIONS=us-east-1 BUCKET="" BUILD_ROLE_ARN="" PREFIX=oc-ci-runner TIERS="8g:8192" BASE_ARN="" RUNNER_BASE="" DRY_RUN=0
while (($#)); do
  arg=$1 val=""
  case $arg in
    --*=*) val=${arg#*=} arg=${arg%%=*} ;;
    --dry-run) DRY_RUN=1; shift; continue ;;
    -h|--help) usage ;;
    --*) (($# >= 2)) || die "$arg needs a value"; val=$2; shift ;;
    *) usage 1 ;;
  esac
  shift
  case $arg in
    --regions) REGIONS=$val ;;
    --bucket) BUCKET=$val ;;
    --build-role-arn) BUILD_ROLE_ARN=$val ;;
    --prefix) PREFIX=$val ;;
    --tiers) TIERS=$val ;;
    --base-image-arn) BASE_ARN=$val ;;
    --runner-base) RUNNER_BASE=$val ;;
    *) die "unknown option $arg (--help)" ;;
  esac
done

[[ $REGIONS =~ ^[a-z]{2}(-[a-z]+)+-[0-9]+(,[a-z]{2}(-[a-z]+)+-[0-9]+)*$ ]] || die "--regions: '$REGIONS'"
[[ $BUCKET =~ ^[a-z0-9{}][a-z0-9.{}-]{1,70}[a-z0-9{}]$ ]] || die "--bucket: not a bucket name: '$BUCKET'"
[[ $BUILD_ROLE_ARN =~ ^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]+$ ]] || die "--build-role-arn: '$BUILD_ROLE_ARN'"
[[ $PREFIX =~ ^[a-z][a-z0-9-]{0,40}$ ]] || die "--prefix: '$PREFIX'"
[[ $TIERS =~ ^[a-z0-9]+:[0-9]+(,[a-z0-9]+:[0-9]+)*$ ]] || die "--tiers: '$TIERS'"
[[ -z $RUNNER_BASE || $RUNNER_BASE =~ ^[a-z0-9.-]+(:[0-9]+)?/[a-z0-9._/-]+(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$ ]] \
  || die "--runner-base: not an image reference: '$RUNNER_BASE'"
[[ -z $BASE_ARN || $BASE_ARN =~ ^arn:aws[a-z-]*:[A-Za-z0-9:/._-]+$ ]] || die "--base-image-arn: '$BASE_ARN'"

aws_q() {
  if ((DRY_RUN)); then printf '+ aws'; printf ' %q' "$@"; printf '\n'; return 0; fi
  aws "$@"
}
if ((!DRY_RUN)); then
  command -v aws >/dev/null || die "the AWS CLI is not installed"
  aws "$CLI_SERVICE" "list-${INSTANCE}s" --generate-cli-skeleton >/dev/null 2>&1 || die "this AWS CLI does not know $CLI_SERVICE; update it"
fi

# ---- stage and hash; a fixed mtime so the same files make the same zip
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
for f in "${FILES[@]}"; do cp "$SRC/$f" "$STAGE/$f"; done
# Another base is another Dockerfile, so another hash and image version.
if [[ -n $RUNNER_BASE ]]; then
  sed -i "s|^ARG BASE=.*|ARG BASE=$RUNNER_BASE|" "$STAGE/Dockerfile"
  grep -qx "ARG BASE=$RUNNER_BASE" "$STAGE/Dockerfile" || die "could not set ARG BASE in the Dockerfile"
fi
for f in "${FILES[@]}"; do touch -d @315619200 "$STAGE/$f"; done
HASH="$(cd "$STAGE" && cat "${FILES[@]}" | sha256sum | cut -c1-16)"
ZIP="$STAGE/$HASH.zip"
(cd "$STAGE" && TZ=UTC zip -X -q "$ZIP" "${FILES[@]}")
log "ci runner $HASH: $(grep -m1 '^ARG BASE=' "$STAGE/Dockerfile" || echo 'no ARG BASE')"

if ((DRY_RUN)); then ACCOUNT="<account>" PARTITION=aws
else
  read -r ACCOUNT CALLER < <(aws sts get-caller-identity --query '[Account,Arn]' --output text)
  PARTITION="$(cut -d: -f2 <<<"$CALLER")"
fi

IFS=, read -r -a regions <<< "$REGIONS"
IFS=, read -r -a tiers <<< "$TIERS"
declare -A ARN VERSION
for region in "${regions[@]}"; do
  bucket=${BUCKET//\{region\}/$region}
  uri="s3://$bucket/ci-runner/$HASH.zip"
  log "$region: upload $uri"
  aws_q --region "$region" s3 cp "$ZIP" "$uri" --only-show-errors

  base=$BASE_ARN
  if [[ -z $base ]]; then
    if ((DRY_RUN)); then aws_q --region "$region" "$CLI_SERVICE" "list-managed-${IMAGE}s" --query 'items[].imageArn' --output text; base='<base-image-arn>'
    else
      mapfile -t arns < <(aws --region "$region" "$CLI_SERVICE" "list-managed-${IMAGE}s" --query 'items[].imageArn' --output text | tr '\t' '\n' | sed '/^$/d')
      ((${#arns[@]} == 1)) || die "$region: found ${#arns[@]} managed base images; choose one with --base-image-arn"
      base=${arns[0]}
    fi
  fi
  q="items[?status=='AVAILABLE' && contains(supportedCpuConfigurations[].architecture, 'X86_64')].imageVersion"
  if ((DRY_RUN)); then aws_q --region "$region" "$CLI_SERVICE" "list-managed-$IMAGE-versions" --image-identifier "$base" --query "$q" --output text; bver='<base-image-version>'
  else
    bver="$(aws --region "$region" "$CLI_SERVICE" "list-managed-$IMAGE-versions" --image-identifier "$base" --query "$q" --output text | tr '\t' '\n' | sed '/^$/d' | sort -V | tail -1)"
    [[ -n $bver ]] || die "$region: no AVAILABLE X86_64 base image version"
  fi

  for t in "${tiers[@]}"; do
    tier=${t%%:*} mib=${t#*:}
    name="$PREFIX-$tier"
    ident="arn:$PARTITION:$ARN_SERVICE:$region:$ACCOUNT:$IMAGE:$name"
    token="oc-ci-$tier-$HASH-$(printf '%s|%s|%s|%s' "$BUILD_ROLE_ARN" "$base" "$bver" "$uri" | sha256sum | cut -c1-12)"
    # Docker in the runner needs the extra OS capabilities; the runner needs no hooks.
    input="\"baseImageArn\":\"$base\",\"baseImageVersion\":\"$bver\",\"buildRoleArn\":\"$BUILD_ROLE_ARN\",\"description\":\"OpenComputer CI overflow runner, tier $tier ($mib MiB), $HASH\",\"codeArtifact\":{\"uri\":\"$uri\"},\"cpuConfigurations\":[{\"architecture\":\"X86_64\"}],\"resources\":[{\"minimumMemoryInMiB\":$mib}],\"additionalOsCapabilities\":[\"ALL\"],\"clientToken\":\"${token:0:64}\""
    key="$region/$tier"
    if ((DRY_RUN)); then
      aws_q --region "$region" "$CLI_SERVICE" "create-$IMAGE" --cli-input-json "{\"name\":\"$name\",$input,\"tags\":{\"opencomputer:ci-overflow\":\"$HASH\"}}"
      echo "# or, when $name exists and no version has $uri:"
      aws_q --region "$region" "$CLI_SERVICE" "update-$IMAGE" --cli-input-json "{\"imageIdentifier\":\"$ident\",$input}"
      ARN[$key]=$ident VERSION[$key]='<imageVersion>'
      continue
    fi
    if out="$(aws --region "$region" "$CLI_SERVICE" "get-$IMAGE" --image-identifier "$ident" --query imageArn --output text 2>&1)"; then
      ARN[$key]=$out
      have="$(aws --region "$region" "$CLI_SERVICE" "list-$IMAGE-versions" --image-identifier "$ident" \
        --query "items[?codeArtifact.uri=='$uri' && state!='FAILED'].imageVersion | [0]" --output text)"
      if [[ -n $have && $have != None ]]; then log "$name ($region): already version $have"; VERSION[$key]=$have; continue; fi
      log "$name ($region): new version"
      read -r "ARN[$key]" "VERSION[$key]" < <(aws --region "$region" "$CLI_SERVICE" "update-$IMAGE" \
        --cli-input-json "{\"imageIdentifier\":\"$ident\",$input}" --query '[imageArn,imageVersion]' --output text)
    elif [[ $out == *ResourceNotFoundException* ]]; then
      log "$name ($region): create"
      read -r "ARN[$key]" "VERSION[$key]" < <(aws --region "$region" "$CLI_SERVICE" "create-$IMAGE" \
        --cli-input-json "{\"name\":\"$name\",$input,\"tags\":{\"opencomputer:ci-overflow\":\"$HASH\"}}" --query '[imageArn,imageVersion]' --output text)
    else
      die "$name ($region): $out"
    fi
  done
done

if ((!DRY_RUN)); then
  deadline=$((SECONDS + POLL_LIMIT_SECONDS))
  pending=("${!ARN[@]}")
  while ((${#pending[@]})); do
    left=()
    for key in "${pending[@]}"; do
      read -r state reason < <(aws --region "${key%%/*}" "$CLI_SERVICE" "get-$IMAGE-version" --image-identifier "${ARN[$key]}" \
        --image-version "${VERSION[$key]}" --query '[state,stateReason]' --output text)
      case $state in
        SUCCESSFUL) log "$key: version ${VERSION[$key]} built" ;;
        PENDING|IN_PROGRESS) left+=("$key") ;;
        *) die "$key: version ${VERSION[$key]} is $state: $reason" ;;
      esac
    done
    pending=("${left[@]}")
    ((${#pending[@]})) || break
    ((SECONDS < deadline)) || die "still building after $((POLL_LIMIT_SECONDS / 60)) min: ${pending[*]}"
    sleep "$POLL_SECONDS"
  done
fi

echo
echo "# Worker vars (services/managed-agents): CI_OVERFLOW_AWS_ACCOUNT_ID=$ACCOUNT"
echo "CI_OVERFLOW_REGIONS=$REGIONS"
echo "CI_OVERFLOW_IMAGE_PREFIX=$PREFIX"
echo "# CI_OVERFLOW_IMAGE_VERSION unset runs each image's latest version"
