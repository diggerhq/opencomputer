# The CI overflow runner (work 168 PR 5): a GitHub Actions job that finds no free slot on its
# organization's computer runs on a cloud overflow runner built from this file. It matches the
# computer's CI golden image (computer/deploy/vm/ci-golden/build.sh) where practical: Ubuntu
# 24.04 x86_64, user runner (docker group, passwordless sudo, like GitHub's images), Docker CE
# with buildx and compose, actions/runner RUNNER_VERSION in /opt/runner, and a subset of the
# ubuntu-latest toolset. selfhost/aws/build-ci-runner-image.sh zips this directory's Dockerfile,
# entrypoint.sh and agent.mjs and has the cloud provider build it once per size tier.
#
# Lifecycle: entrypoint.sh makes the job cgroup and starts dockerd in it, then the agent
# (agent.mjs) on :8080; the launcher (services/managed-agents/src/ci-overflow) POSTs the job's JIT
# config and size to /job, the agent confines the job cgroup to the size (2x8: 2 vCPU / 8 GB, 4x16,
# 8x32) so the job cannot burst to the runner's 16 vCPU / 32 GB, the runner takes that one job,
# and the agent exits. VERIFY: the runner stops when its process exits (the
# launcher terminates it on the job's completed webhook and AWS at its maximum duration anyway).
FROM public.ecr.aws/ubuntu/ubuntu:24.04

ARG RUNNER_VERSION=2.339.0
# Optional: the release's sha256 for actions-runner-linux-x64-$RUNNER_VERSION.tar.gz.
ARG RUNNER_SHA256=
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

# The golden image's packages, plus what ubuntu-latest jobs commonly assume.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget git git-lfs jq unzip zip xz-utils zstd tar gzip bzip2 \
      build-essential pkg-config make cmake python3 python3-pip python3-venv pipx \
      openssh-client rsync gnupg lsb-release sudo tini iptables nodejs npm \
      libicu74 libkrb5-3 liblttng-ust1t64 libssl3t64 zlib1g \
 && rm -rf /var/lib/apt/lists/*

# Docker CE from Docker's apt repository (the golden image runs get.docker.com, which does this).
RUN install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL --retry 5 https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
 && rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash runner \
 && usermod -aG docker runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner && chmod 0440 /etc/sudoers.d/runner

RUN set -eu; tgz="actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"; cd /tmp \
 && curl -fsSL --retry 5 -o "$tgz" "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/$tgz" \
 && if [ -n "$RUNNER_SHA256" ]; then echo "$RUNNER_SHA256  $tgz" | sha256sum -c -; fi \
 && mkdir -p /opt/runner && tar -xzf "$tgz" -C /opt/runner && rm "$tgz" \
 && /opt/runner/bin/installdependencies.sh \
 && chown -R runner:runner /opt/runner \
 && mkdir -p /opt/oc-ci

COPY entrypoint.sh agent.mjs /opt/oc-ci/
RUN chmod 0755 /opt/oc-ci/entrypoint.sh

# The runner drops to user runner itself (agent.mjs, runuser); dockerd needs root.
ENV PORT=8080 OC_CI_RUNNER=/opt/runner/run.sh OC_CI_RUN_AS=runner
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/oc-ci/entrypoint.sh"]
