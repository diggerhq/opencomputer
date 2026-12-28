#!/usr/bin/env bash
# Which CI golden disk a release may run (work 168): the one this repository's
# default branch built for a tree of deploy/vm/ci-golden, named by digest.
#
#   ci-golden-pin.sh <tree> [<git ref>]    prints ghcr.io/diggerhq/oc-ci-golden@sha256:<digest>,
#                                          or fails and prints nothing
#
# <tree> is `git rev-parse <commit>:computer/deploy/vm/ci-golden`. The release
# pipeline runs this for the commit it releases and writes the line into the
# release as deploy/ci-golden.pin; a computer with CI on pulls exactly that
# digest (deploy/vm/ci-golden-pull.sh). Unlike the session image, no pin means
# a release without one, not no release: CI keeps the golden it has.
#
# The checks are image-pin.sh's (the tag names a digest; .github/workflows/
# ci-golden.yml built that digest on <git ref>, on a GitHub-hosted runner,
# attested; from <tree>), with this package, workflow and tree.
set -euo pipefail
PIN_KIND=ci-golden exec bash "$(dirname "${BASH_SOURCE[0]}")/image-pin.sh" "$@"
