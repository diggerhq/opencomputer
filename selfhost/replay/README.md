# Matched replay

Test tooling. It runs the same scripted Slack turns through a self-hosted
gateway and host, with stand-ins for Slack, the model and the telemetry store,
and prints the timing gate of design 029 §4.8 from the rows the product wrote.
Nothing here is a copy of product code: the gateway, the host, the runner, the
telemetry collector and the `slack_shadow` and `slack_chain` pipes are the
product's own.

## What stands in for what

| Real service | Stand-in | How the product reaches it |
|---|---|---|
| Slack Web API | `standin.mjs`, `/slack/<method>` | `SP_SLACK_API_URL` on the gateway and the host |
| Tinybird Events API | `standin.mjs`, `/tinybird/v0/events` | `TINYBIRD_API_URL` and `TINYBIRD_APPEND_TOKEN` on the gateway; the host posts to the collector (`computer/telemetry/collector`, under `wrangler dev`), which forwards there |
| Model | `model.mjs` | `api.anthropic.com` resolves to it on the machine (`/etc/hosts`, a locally trusted certificate), so the product's model profile is unchanged |
| Slack's events to us | `send.mjs` | a signed `app_mention` to the gateway's webhook |

The stand-in writes one file per datasource, `<rows-dir>/calvin_events.ndjson`
and `<rows-dir>/calvin_turns.ndjson`, one row per line as the product posted it.

## A turn is scripted by its message

The model stand-in reads the person's message: steps joined by ` then `, each
`call <tool> <json>` or `say <n> words over <s>s`. So a cohort is one line of
text sent many times, and both writers see the same turn.

## Running it

On a scratch machine (it rewrites the machine's trust store and `/etc/hosts`),
after `sudo selfhost/host-install.sh --build-gateway`:

```sh
selfhost/replay/up.sh                                   # stand-ins up, gateway and host pointed at them, Slack installed
selfhost/replay/all.sh > ~/replay/all.log 2>&1          # every cohort, three runs each; two and a quarter hours
SIGNING_SECRET=standin-signing-secret node run.mjs ~/replay/rows warm    # or one cohort
```

`run.mjs` and `all.sh` take one input, `GATEWAY`: the address messages are
sent to (this machine's gateway unless set). The same scripts drive a platform
elsewhere, with this machine as its linked host:

```sh
selfhost/replay/link.sh <file>                          # SP_GATEWAY_URL, SP_HOST_ID, SP_HOST_TOKEN of that platform
GATEWAY=https://<the platform> selfhost/replay/all.sh
```

That platform sends its Slack calls and its telemetry to this machine's
stand-in, which must then be reachable from it: behind TLS, under a path
nobody can guess, though every token in play is made up.
It also needs the made-up model key this machine's gateway has
(`COMPUTER_ANTHROPIC_API_KEY=sk-ant-standin-not-a-key`): with no key the
platform refuses the turn and the runner posts one message, no reply. The
model itself stays the stand-in on this machine.

A cohort is three runs, labels 1 to 3, taking turns message by message: the
one judged, and the two extra replays its A/A rows come from. What drifts
over a cohort's minutes falls on the three alike. `all.sh` removes the
runners a cohort left before the next one starts. A turn that does not close
ends the cohort and `all.sh` with an error; nothing of that cohort is written.

What `up.sh` has to arrange, beyond settings:

- **One address both containers reach.** A runner's container has the
  machine's own address as itself, so the stand-ins listen on an extra address
  on `lo` (`192.168.250.1`), which the gateway's container and the runners
  both reach.
- **The gateway as a runner reaches it.** The gateway publishes on 127.0.0.1,
  which in a runner is the runner. A forwarder listens on the extra address
  and `PUBLIC_URL` names it; without it a new thread's start block is not
  read and every new thread waits 10 s. A stock install has no such gap: its
  `PUBLIC_URL` is the public origin.
- **One Slack stand-in for both.** The gateway and the host each have
  `SP_SLACK_API_URL`; `up.sh` sets both from one variable and stops if they
  differ.
- **No spare runners** (`SP_POOL_SIZE=0`), so `new` and `cold` start one.

`run.mjs` writes each run's rows to `<rows-dir>/<cohort>-<label>.ndjson` and
appends its window and its count of turns to `<rows-dir>/runs.ndjson`. The table:

```sh
D=~/replay/rows
python computer/telemetry/tinybird/scripts/slack_gate.py \
  "warm=$D/warm-1.ndjson@<since>/<until>" --aa "warm=$D/warm-2.ndjson@<since>/<until>" --aa "warm=$D/warm-3.ndjson@<since>/<until>"
```

Each run of a cohort sends the same messages in the same order, in a thread
of its own, so turn numbers, call order and block order match across the
three files; turn and block ids differ.

Cohorts: `warm`, `new`, `cold`, `long`, `tools`, `card`, `file`. Fewer than
20 paired turns in a cohort is a hold, so a run is 21 turns or more. The
first production turns go into the same table as one more cohort
(`production=production`).

## What it does not show

**A lower bound, no network between host and platform.** On one machine the
gateway and the host are a loopback apart, so the hop the platform-side
writer adds (host to platform, platform to Slack) costs nothing here. A rise
in this table fails the writer; no rise does not pass the gate. The gate's
evidence is the same replay against a deployed platform (`GATEWAY`), and then
production.

**The file's own moment.** The shadow writer uploads nothing, and the
runner's `files.completeUploadExternal` comes after it has posted the bytes,
so the two are not the same moment. The `file` cohort is judged on the other
moments of a turn that uploads; "file shown" is not compared.

Slack's own time: the stand-in answers at once, so "shown in Slack" here is
"the call was answered" (a delay in the stand-in would slow the runner's
calls alone, since the shadow sends nothing). Rate
limits, retries after Slack errors and files Slack rejects are not replayed.

## Known traits of the rig

**`model.denied` after every turn** (`reason: route`, `route: other`,
provider `anthropic-key`). The harness makes one request per turn that is
neither `POST /v1/messages` nor `POST /v1/messages/count_tokens`, the only
routes of that profile (`computer/modelproxy/profiles/default.json`), and the
host's model proxy answers it 404 (`matchRoute` in
`computer/modelproxy/proxy.go`). The event does not carry the path, so which
request it is has not been named. It comes after the turn's last Slack call
and is no part of any measured moment.

## How a difference is taken apart

`split.py ROWS_DIR COHORT...` splits the writer's lag on the first urgent
batch of each turn into host sent → object received and received → writer
`requested_at`. `standin-lag.py ROWS_DIR COHORT...` sets the runner's
`requested_at` against the stand-in's own arrival time for the same call, the
second source for the runner's side of the table.
