#!/bin/sh
# Wires the replay on one machine, after `selfhost/host-install.sh --build-gateway` (selfhost/replay/README.md).
# Rerunnable; each run starts the gateway on a fresh volume. A scratch machine only: it trusts a certificate of its
# own for api.anthropic.com, points that name at itself, and rewrites the gateway's and the host's settings.
#
# Invariant: the gateway and the host are given the Slack stand-in from one variable here, and the script stops
# if their two settings differ (nothing in the product makes them agree: they are two containers).
set -eu
OC=$(cd "$(dirname "$0")/../.." && pwd); R=${REPLAY_DIR:-$HOME/replay}; IPA=192.168.250.1; PORT=9100
SLACK=http://$IPA:$PORT/slack
# one address the gateway's container and the runners' containers both reach: an extra one on lo (pasta gives a runner the machine's own address, so that one is the runner itself)
ip addr show dev lo | grep -q "$IPA/32" || sudo ip addr add $IPA/32 dev lo
mkdir -p $R/rows $R/tls
U=$(id -u oc-gateway)
G="sudo -u oc-gateway env XDG_RUNTIME_DIR=/run/user/$U"

# 1. Slack and Tinybird stand-in
pkill -f standin.mjs || true
(setsid nohup node $OC/selfhost/replay/standin.mjs $PORT $R/rows ${SLACK_MS:-0} > $R/standin.log 2>&1 < /dev/null &)

# 2. the model: api.anthropic.com is the stand-in on this machine, with a certificate this machine trusts
if [ ! -f $R/tls/model.crt ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj /CN=api.anthropic.com -addext subjectAltName=DNS:api.anthropic.com -keyout $R/tls/model.key -out $R/tls/model.crt 2>/dev/null
  sudo cp $R/tls/model.crt /usr/local/share/ca-certificates/replay-model.crt && sudo update-ca-certificates >/dev/null
fi
grep -q api.anthropic.com /etc/hosts || echo "127.0.0.1 api.anthropic.com" | sudo tee -a /etc/hosts >/dev/null
sudo pkill -f fake-model.mjs || true
(sudo setsid nohup $(command -v node) $OC/computer/src/dev/fake-model.mjs 443 $R/tls/model.key $R/tls/model.crt > $R/model.log 2>&1 < /dev/null &)
sudo systemctl restart oc-modelproxy 2>/dev/null || sudo systemctl list-units --all | grep -i modelproxy

# 3. the collector, in front of the stand-in, and a credential for this host
cd $OC/computer/telemetry/collector
[ -d node_modules ] || npm ci >/dev/null 2>&1
if [ ! -f $R/credential ]; then
  node --experimental-strip-types --input-type=module -e "
    import fs from 'node:fs';
    const c = await import('$OC/computer/telemetry/collector/src/credential.ts');
    const k = await c.generateKeys();
    const t = await c.sign({ org_id: process.argv[1], host_id: 'replay-host', exp: Math.floor(Date.now()/1000) + 7*86400 }, k.privateKey);
    fs.writeFileSync('$R/credential', t, { mode: 0o600 }); fs.writeFileSync('$R/public', k.publicKey);
  " "${ORG:-org_selfhost}"
fi
printf 'TINYBIRD_APPEND_TOKEN=standin\nREPO_DIGEST_KEY=replay\nCREDENTIAL_PUBLIC_KEY=%s\n' "$(cat $R/public)" > .dev.vars
pkill -f "wrangler dev" || true; pkill -f workerd || true
(setsid nohup npx wrangler dev --port 8787 --ip 127.0.0.1 --var TINYBIRD_API_URL:http://127.0.0.1:$PORT/tinybird > $R/collector.log 2>&1 < /dev/null &)

# 3b. the gateway's own address as a runner reaches it: it publishes on 127.0.0.1 only, which in a runner is the runner
pkill -f replay-forward || true
(setsid nohup node -e "/* replay-forward */ require('net').createServer(c => { const u = require('net').connect(8080, '127.0.0.1'); c.pipe(u).pipe(c); c.on('error', () => u.destroy()); u.on('error', () => c.destroy()); }).listen(8080, '$IPA')" > $R/forward.log 2>&1 < /dev/null &)

# 4. gateway settings
E=/var/lib/oc-gateway/selfhost/.env
sudo touch $E
set_env() { sudo sh -c "grep -v '^$2=' $1 > $1.new || true; echo '$2=$3' >> $1.new; cat $1.new > $1; rm $1.new"; }
sudo grep -q '^SETUP_TOKEN=' $E || set_env $E SETUP_TOKEN $(openssl rand -hex 32)
set_env $E PUBLIC_URL http://$IPA:8080
set_env $E GATEWAY_ORG org_selfhost
set_env $E GATEWAY_PORT 8080
set_env $E ANTHROPIC_API_KEY sk-ant-standin-not-a-key
set_env $E SP_SETUP_OPEN 1
set_env $E SP_SLACK_API_URL $SLACK
set_env $E TINYBIRD_API_URL http://$IPA:$PORT/tinybird
set_env $E TINYBIRD_APPEND_TOKEN standin
sudo chown oc-gateway:oc-gateway $E; sudo chmod 600 $E

# 5. host settings
H=/etc/opencomputer/selfhost.env
set_env $H SP_POOL_SIZE 0
set_env $H SP_SLACK_API_URL $SLACK
set_env $H SP_TELEMETRY_URL http://127.0.0.1:8787
set_env $H SP_TELEMETRY_CREDENTIAL "$(cat $R/credential)"

[ "$(sudo sed -n 's/^SP_SLACK_API_URL=//p' $E)" = "$(sudo sed -n 's/^SP_SLACK_API_URL=//p' $H)" ] || { echo 'the gateway and the host name different Slack stand-ins'; exit 1; }

# 6. gateway up on a fresh volume, host linked, Slack installed
$G systemctl --user daemon-reload
$G systemctl --user stop opencomputer-gateway.service 2>/dev/null || true
$G sh -c "cd /; podman volume rm -f opencomputer_gateway-data" || true
$G systemctl --user enable --now opencomputer-gateway.service
for i in $(seq 60); do curl -s -o /dev/null http://localhost:8080/ && break; sleep 2; done
cd $OC && sudo selfhost/host-install.sh --link-gateway
sudo systemctl restart slack-presence-host
sleep 5
T=$(sudo sed -n 's/^SETUP_TOKEN=//p' $E); B=http://localhost:8080
echo "setup/slack $(curl -s -o /tmp/o1 -w '%{http_code}' -X POST $B/setup/slack -H "authorization: Bearer $T" -d client_id=1.2 -d client_secret=standin-client-secret -d signing_secret=standin-signing-secret)"
STATE=$(curl -s -X POST $B/v1/computer/slack/install -H "authorization: Bearer $T" -H 'content-type: application/json' -d '{}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(new URL(JSON.parse(s).url).searchParams.get("state")))')
curl -s -o /dev/null -D - "$B/api/managed-agents/computer/slack/callback?code=x&state=$STATE" | grep -i -E "^HTTP|^location" | sed -E 's/state=[^&]+/state=<s>/'
curl -s http://127.0.0.1:8787/healthz | cut -c1-200; echo
curl -s http://127.0.0.1:$PORT/healthz; echo
echo UP_DONE
