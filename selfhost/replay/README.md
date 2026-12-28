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
| Model | `computer/src/dev/fake-model.mjs` | `api.anthropic.com` resolves to it on the machine (`/etc/hosts`, a locally trusted certificate), so the product's model profile is unchanged |
| Slack's events to us | `send.mjs` | a signed `app_mention` to the gateway's webhook |

The stand-in writes one file per datasource, `<rows-dir>/calvin_events.ndjson`
and `<rows-dir>/calvin_turns.ndjson`, one row per line as the product posted it.

## A turn is scripted by its message

The model stand-in reads the person's message: steps joined by ` then `, each
`call <tool> <json>` or `say <n> words over <s>s`. So a cohort is one line of
text sent many times, and both writers see the same turn.

## Running it

```sh
node standin.mjs 9100 ~/replay/rows &
SIGNING_SECRET=… node run.mjs ~/replay/rows warm 21 1   # a cohort
SIGNING_SECRET=… node run.mjs ~/replay/rows warm 21 2   # the same again, twice: the two
SIGNING_SECRET=… node run.mjs ~/replay/rows warm 21 3   # extra replays its A/A rows come from
```

`run.mjs` appends each run's window to `<rows-dir>/runs.ndjson`. The table:

```sh
E=~/replay/rows/calvin_events.ndjson
python computer/telemetry/tinybird/scripts/slack_gate.py \
  "warm=$E@<since 1>/<until 1>" --aa "warm=$E@<since 2>/<until 2>" --aa "warm=$E@<since 3>/<until 3>"
```

Each run of a cohort sends the same messages in the same order, in a thread
of its own, so turn numbers, call order and block order match across the
three files; turn and block ids differ.

Cohorts: `warm`, `new`, `cold`, `long`, `tools`, `card`, `file-small`,
`file-mid`, `file-large`. Fewer than 20 paired turns in a cohort is a hold, so
a run is 21 turns or more. The first production turns go into the same table
as one more cohort (`production=production`).

## What it does not show

Slack's own time: the stand-in answers at once (or after a fixed delay, its
third argument), so "shown in Slack" here is "the call was answered". Rate
limits, retries after Slack errors and files Slack rejects are not replayed.
