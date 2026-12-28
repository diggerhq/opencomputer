# The CI overflow runner (work 168 PR 5): a GitHub Actions job that finds no free slot on its
# organization's computer runs on a cloud overflow runner built from this file. Its base is the
# computer's CI golden disk (work 168 PR 7) as a container image: GitHub's own ubuntu-24.04
# runner image from actions/runner-images (computer/deploy/vm/ci-golden/runner-images.sh), with
# user runner (uid 1001, docker group, passwordless sudo), Docker CE with buildx and compose, and
# actions/runner in /opt/runner. ci-golden.yml's container job publishes it from the disk
# (computer/deploy/vm/ci-golden-container.sh) as ghcr.io/diggerhq/oc-ci-runner:<tag> (all of it,
# GitHub's size: AWS Lambda's MicroVM image build takes it), public, linux/amd64, gzip layers.
# This file adds only our layer: the agent and its entrypoint.
# selfhost/aws/build-ci-runner-image.sh zips this directory's Dockerfile, entrypoint.sh and
# agent.mjs and has the cloud provider build it once per size tier.
#
# BASE is pinned by digest and must work as it is (a builder may take no build arguments). A new
# golden: re-pin to main's `<tree>` digest (`crane digest ghcr.io/diggerhq/oc-ci-runner:<tree>`).
#
# Lifecycle: entrypoint.sh makes the job cgroup and starts dockerd in it, then the agent
# (agent.mjs) on :8080; the launcher (services/managed-agents/src/ci-overflow) POSTs the job's JIT
# config and size to /job, the agent confines the job cgroup to the size (2x8: 2 vCPU / 8 GB, 4x16,
# 8x32) so the job cannot burst to the runner's 16 vCPU / 32 GB, the runner takes that one job,
# and the agent exits. VERIFY: the runner stops when its process exits (the
# launcher terminates it on the job's completed webhook and AWS at its maximum duration anyway).
ARG BASE=ghcr.io/diggerhq/oc-ci-runner:5982538f8fdf9e2f05c967a9721e6dece4ec234d@sha256:79c446ef9843fbb07676820e105b0b77d5f27067b7756550690f45ac272ebdb0
FROM ${BASE}

USER root
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8

# What the entrypoint and the agent need, from the base: the golden's runner user and
# /opt/runner, dockerd, node, runuser. tini: the base's, else Docker's own docker-init, else
# tini's static release, pinned. GitHub's image has neither, and a dangling /usr/bin/tini is an
# entrypoint the cloud provider refuses only at start ("invalid container entrypoint"); the build
# fails here instead.
ARG TINI_URL=https://github.com/krallin/tini/releases/download/v0.19.0/tini-static-amd64
ARG TINI_SHA256=c5b0666b4cb676901f90dfcb37106783c5fe2077b04590973b885950611b30ee
RUN set -eu; id -nG runner | grep -qw docker; test -x /opt/runner/run.sh; \
    command -v dockerd node runuser iptables >/dev/null; \
    if ! t="$(command -v tini)"; then \
      if [ -x /usr/bin/docker-init ]; then t=/usr/bin/docker-init; \
      else curl -fsSL --retry 5 -o /usr/bin/tini "$TINI_URL" \
        && echo "$TINI_SHA256  /usr/bin/tini" | sha256sum -c - && chmod 0755 /usr/bin/tini; t=/usr/bin/tini; fi; \
    fi; \
    [ "$t" = /usr/bin/tini ] || ln -sf "$t" /usr/bin/tini; \
    /usr/bin/tini --version; \
    mkdir -p /opt/oc-ci

COPY entrypoint.sh agent.mjs /opt/oc-ci/
RUN chmod 0755 /opt/oc-ci/entrypoint.sh

# The runner drops to user runner itself (agent.mjs, runuser); dockerd needs root.
ENV PORT=8080 OC_CI_RUNNER=/opt/runner/run.sh OC_CI_RUN_AS=runner
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/oc-ci/entrypoint.sh"]
