#!/bin/sh
# The CI overflow runner's entrypoint: make the job cgroup, start dockerd in it, then the agent,
# which takes one job's JIT config and size, confines the job cgroup to that size and exits after
# the job. Never echoes the environment or the agent's requests.
#
# The job cgroup (cgroup v2), so a job runs at its label's size, not the runner's burst ceiling:
#   /sys/fs/cgroup/oc-ci          the limits (agent.mjs sets cpuset.cpus, cpu.max, memory.max)
#   /sys/fs/cgroup/oc-ci/runner   dockerd, containerd and, per job, the runner
#   /sys/fs/cgroup/oc-ci/docker   every container (dockerd's cgroup-parent)
# The agent stays outside it. Without cgroup v2 the job runs unconfined and the agent says so.
# VERIFY on an overflow runner: cgroup2 is mounted (or mountable) and its controllers are writable.
set -eu

# Open files: the VM's default is too few for jobs that GitHub's hosted runners (65536)
# pass, e.g. actions/download-artifact of a many-file artifact fails with EMFILE. Set before
# dockerd and the agent, so both and every job inherit it; the hard limit if 65536 is refused.
# shellcheck disable=SC3045 # dash (the image's /bin/sh) has ulimit -n and -H.
ulimit -n 65536 2>/dev/null || ulimit -n "$(ulimit -Hn)" 2>/dev/null || true
# shellcheck disable=SC3045
echo "oc-ci: open files $(ulimit -n)" >&2

cg=/sys/fs/cgroup
job="$cg/oc-ci"

job_cgroup() {
  if [ ! -f "$cg/cgroup.controllers" ]; then
    mkdir -p "$cg"
    mount -t cgroup2 none "$cg" 2>/dev/null || return 1
  fi
  # A container runtime may mount it read-only; a VM's own kernel does not.
  [ -w "$cg/cgroup.procs" ] || mount -o remount,rw "$cg" 2>/dev/null || true
  mkdir -p "$cg/oc-init" "$job/runner" "$job/docker" 2>/dev/null || return 1
  # Outside the true root a cgroup that hands controllers down holds no processes: move ours out.
  for pid in $(cat "$cg/cgroup.procs"); do
    echo "$pid" >"$cg/oc-init/cgroup.procs" 2>/dev/null || true
  done
  for c in cpuset cpu memory pids; do
    grep -qw "$c" "$cg/cgroup.controllers" || continue
    echo "+$c" >"$cg/cgroup.subtree_control" 2>/dev/null || true
    echo "+$c" >"$job/cgroup.subtree_control" 2>/dev/null || true
  done
  grep -qw cpu "$job/cgroup.subtree_control" && grep -qw memory "$job/cgroup.subtree_control"
}

cgroup_parent=""
if job_cgroup; then
  cgroup_parent=',"cgroup-parent":"/oc-ci/docker"'
else
  echo "oc-ci: no job cgroup (cgroup v2 cpu and memory); jobs run unconfined" >&2
fi

# Containers resolve through the runner's resolver. VERIFY: Docker's embedded DNS on the
# runner's network; use-vc (DNS over TCP) avoids the UDP path the offload spike found flaky.
dns="$(sed -n 's/^nameserver[[:space:]]*\([0-9.]*\)$/"\1"/p' /etc/resolv.conf | paste -sd, -)"
mkdir -p /etc/docker
printf '{"dns":[%s],"dns-opts":["use-vc"],"log-driver":"json-file","log-opts":{"max-size":"20m"}%s}\n' \
  "${dns:-\"1.1.1.1\"}" "$cgroup_parent" > /etc/docker/daemon.json

if [ -n "$cgroup_parent" ]; then
  # shellcheck disable=SC2016 # $$ and $0 are the inner shell's.
  sh -c 'echo $$ > "$0/cgroup.procs" && exec dockerd' "$job/runner" >/var/log/dockerd.log 2>&1 &
else
  dockerd >/var/log/dockerd.log 2>&1 &
fi
i=0
until docker info >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    echo "oc-ci: dockerd did not start; jobs run without Docker" >&2
    tail -n 20 /var/log/dockerd.log >&2 || true
    break
  fi
  sleep 0.5
done

exec node /opt/oc-ci/agent.mjs
