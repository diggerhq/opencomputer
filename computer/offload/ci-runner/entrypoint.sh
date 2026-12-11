#!/bin/sh
# The CI overflow runner's entrypoint: start dockerd, then the agent, which takes one job's JIT
# config and exits after it. Never echoes the environment or the agent's requests.
set -eu

# Containers resolve through the MicroVM's resolver. VERIFY: Docker's embedded DNS on the
# MicroVM network; use-vc (DNS over TCP) avoids the UDP path the offload spike found flaky.
dns="$(sed -n 's/^nameserver[[:space:]]*\([0-9.]*\)$/"\1"/p' /etc/resolv.conf | paste -sd, -)"
mkdir -p /etc/docker
printf '{"dns":[%s],"dns-opts":["use-vc"],"log-driver":"json-file","log-opts":{"max-size":"20m"}}\n' \
  "${dns:-\"1.1.1.1\"}" > /etc/docker/daemon.json

dockerd >/var/log/dockerd.log 2>&1 &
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
