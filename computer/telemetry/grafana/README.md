# Calvin telemetry: Grafana

Seven dashboards and the alert rules
(work 054, "Dashboards and alerts"),
generated from `dashboards.mjs`, `rules.mjs`, `sql.mjs` and
`../thresholds.json`. Never edit the JSON by hand:

```bash
node telemetry/grafana/render.mjs           # regenerate after changing thresholds or queries
node telemetry/grafana/render.mjs --check   # CI: fails when stale or a threshold exceeds its budget
```

## Setup (Grafana Cloud)

1. Install the ClickHouse data source plugin (`grafana-clickhouse-datasource`) and, for the trace gantt, `marcusolsson-gantt-panel`.
2. Add a ClickHouse data source whose UID is the value of `DATASOURCE_UID` in `rules.mjs` (the rules refer to it by UID): server `clickhouse.<region>.tinybird.co`, port 443, protocol HTTP, secure; user and password as in [Tinybird's Grafana guide](https://www.tinybird.co/docs/forward/guides/connect-grafana), with the read-only Grafana token (see `../tinybird/README.md`, "Tokens") as the password.
3. Load `dashboards/*.json` with `load-dashboards.mjs` (a fresh stack: import them through Dashboards → Import and choose that data source for `$datasource`). Change dashboards in `dashboards.mjs` or `render.mjs`, not in Grafana: the loader refuses a dashboard changed there since its last load, until the change is carried here and it is loaded with `--take-over`.
4. Load the rules and their delivery with `provision.mjs` (below), not by hand.

## Reading Tinybird

Rules, dashboards and every ad-hoc query share one Tinybird read budget,
about 90 vCPU-seconds a minute, counted for the whole organization, not per
token. Over it, Tinybird answers 429, and a rule that gets a 429 is blind:
it cannot fire while it errors (2026-12-28 14:54–15:10, parallel replays).
So, for any query you run by hand or from a script:

- One query at a time, never in parallel; after each, pause at least as long as it took.
- Stay away from :00 and :05 past the hour, when the rule groups evaluate together.
- Select only the columns the query needs; a query over `turns` or a week of `calvin_events` costs seconds.
- After a 429, wait a minute before the next query.

`daily-look.mjs` already works this way. Dashboards refresh every 15 minutes at most.

## Alerts live (work 216)

```bash
GRAFANA_TOKEN=… ALERT_EMAIL=… [SRE_BOT_API_KEY=…] node telemetry/grafana/provision.mjs [--dry-run]
```

Idempotent. It loads only the rules in its `LIVE` list (each waiting rule says
there what it waits for), a notification template, two contact points and the
notification policy:

| Rules | Go to |
| --- | --- |
| All | The SRE bot: a webhook to the Computer API's `POST /bots/{bot}/tell`, with an API key as `x-api-key` |
| `email: "true"` (absence rules and no-host: the product may be down, and the bot runs on it) | The bot and, by Grafana's own mail, `ALERT_EMAIL` |
| `route: "person"` (`delivery.mjs`: a send to the bot failed, or rules cannot evaluate) | `ALERT_EMAIL` only |

Without `SRE_BOT_API_KEY` there is no webhook: an existing `sre-bot` contact
point is removed, every rule goes to `ALERT_EMAIL`, and `calvin-delivery-bot-failed`
is paused. That is how it is loaded today (2026-12-28), until a key made for this
exists: Grafana stores the key in plaintext, readable by its admins, so never pass
a personal or broad key.

The delivery rules read Grafana Cloud's usage metrics (`grafanacloud-usage`),
so they work while Tinybird and the product are down.

## Computer API (work 084)

`computer-api.mjs` builds `dashboards/computer-api.json` (uid
`calvin-computer-api`), the Slack-by-protocol panels at the end of Speed, and
the `calvin-computer-api` rule group, from the `computer_api` rows of
`../thresholds.json`. Its top row, **Do we need to optimize?**, has one panel
per candidate (Computer DO contention, SessionLog append/commit, Slack K2/K3
v4 ÷ v3, runner journaling on the hot path), each with its threshold line and
the reasoning in its description; the `optimize_checks` endpoint returns the
same checks with a verdict. Rows `kind: decision` are those checks; rows
`kind: alert` each need a rule (`render.mjs` fails otherwise).

The Computer DO's CPU time is not in Tinybird: blue's `do_*` timings measure
awaits, since a Worker's clock does not advance during synchronous code. Check
it in Cloudflare's GraphQL analytics (the query is in the 084 instrumentation
answers); no panel reads Cloudflare.

## Rules

KPI rules come from `thresholds.json` (one per KPI and path); each returns 0
below its minimum sample count. Fixed rules: K7 failure ratio, any
`queue.failed`/`turn.abandoned`, dispatches parked without a host, K8 rate
limiting and error ratio, canary missing or failing, telemetry drops, batch
gaps, dispatches with no runner events, host silent, gateway down, pipeline
silent, and deploy regression by `runner_version` and `gateway_version`.
Absence rules treat no data as firing. Group `calvin-computer-api`: event
freshness p95, API 503 ratio, journal gaps, recover alarms, held-write
timeouts, wire refusals, and Slack K2/K3 on v4 runners vs v3.

K8 has no latency threshold: runners emit `surface.call` only for slow,
failed or rate-limited calls, so a p95 over those events is not the call
latency.
