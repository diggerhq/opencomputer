# Calvin telemetry: Tinybird project

One datasource of facts, pipes that derive turns from it, and sixteen endpoints
(work 054, "Tinybird project").
Built and tested in CI against Tinybird Local, and deployed with
`tb --cloud deploy` (`TB_TOKEN`, `TB_HOST`).

| datasource | one row per | sort key | retention | dedup |
|---|---|---|---|---|
| `calvin_events` | event (the shared envelope; `data` is a JSON string) | `session_key, occurred_at, event_id` | 90 days | `LIMIT 1 BY event_id` |
| `turn_dispatches` | the gateway's `dispatch.sent` with a public turn id (`tn_…`), filled on insert by `turn_dispatches_mv` so `turns` joins it without reading `data` across every event | `dispatch_id, dispatched_at` | 90 days | `LIMIT 1 BY event_id` |
| `turn_runner_events` | the runner's events that name a turn (`turn_id` set), all columns of `calvin_events`, copied on insert by `turn_runner_events_mv` so `turns` reads 2M rows instead of every event (work 216 gap 3) | `turn_id, occurred_at, event_id` | 90 days | `LIMIT 1 BY event_id` |
| `turn_trace_events` | the nine gateway and host events `turns` joins by `trace_id` (`trace_facts`), copied on insert by `turn_trace_events_mv`; an event added to `trace_facts` must be added to the MV filter (gap 3) | `trace_id, occurred_at, event_id` | 90 days | `LIMIT 1 BY event_id` |
| `turn_prompts` | the runner's `prompt.pushed` that started a turn (no `turn_id`), by its public turn id, with `by`; filled on insert by `turn_prompts_mv` so `turns` joins it without reading `data` across every event | `public_turn_id, pushed_at` | 90 days | `LIMIT 1 BY event_id` |
| `turn_origins` | the gateway's `dispatch.sent` with a `session_kind` (where the session is rendered: `thread`, Slack; `api`, not) and `via` (where the message came from: `slack`, `app`, `api`, …), by its public turn id; what `turns` takes a turn's origin from; filled on insert by `turn_origins_mv`, from gateway versions that report it | `dispatch_id, dispatched_at` | 90 days | `LIMIT 1 BY event_id` |
| `turn_starts` | the host's start events by session (`runner.launched`, `runner.claimed`, `runner.ready`, `fork.done`); what `turns` derives `path` and the start times from where the runner and the trace say nothing (API turns: the runner mints its own trace), `path_source` and `start_source` say which (work 216); filled on insert by `turn_starts_mv` | `session_key, occurred_at, event_id` | 90 days | `LIMIT 1 BY event_id` |
| `calvin_turns` | legacy: the wide row runners wrote before calvin#49; read only through `turns` | `sent_at, org_id, path` | 400 days | `LIMIT 1 BY turn_id` |

Processes report facts, never derived numbers: what happened, when, and which
turn and trace it belongs to. Every interval, offset and KPI input is SQL here,
so a formula is fixed in one place and applies to history.

| pipe | one row per | derived from |
|---|---|---|
| `turns` | turn: every offset from `sent_at`, TTFT, K3 overhead, longest silence and its cause, tool input vs run time, thinking time, first content (`first_content_ms`: the first write that was not the turn's opening `Started` card, tagged `placeholder` on its `surface.call`; K3 uses it, K2 stays on `first_visible_ms`; `overhead_ms` is blank for a turn whose first content landed after `turn.ended`, so K3 leaves held answers out), the context at the first request (`ctx_tokens`), first-token waits after tool results (`inter_call_ttft_ms` sum, `inter_call_ttft_max_ms`), usage, cost | runner facts by `turn_id`, gateway and host events by `trace_id`, the gateway's send by the public turn id (`turn_dispatches`: `received_at`, `dispatched_at`, `queue_ms` = receipt → turn start, absolute so the offsets from `sent_at` keep their meaning); `queue_busy_ms` = the part of that wait behind the session's previous turn, so a limit can cover launch and park alone; `shown_ms` = receipt → the answer first shown, from the source `shown_source` names by what proves where the sender waits: a message from Slack (`turn_origins.via` = slack, also a reply into a session started in the app and bound to its thread) → `slack`; else where the gateway rendered the session (`session_kind`: thread → `slack`, so a message written in the app to a Slack session is timed by Slack's first write; api → `session`), else the runner's `surface` = slack (#1744), else a Slack key (runners before host protocol 9); `slack` is Slack's first write, as `first_visible_ms` (counted when it lands, also after `turn.ended`: host protocol 4 streams a finished answer; longest silence and K3's `first_content_ms` still count only writes up to the end), `session` the first `model.block_started` with `hidden` false; blank when nothing proves it (a `cs_` key alone does not, since protocol 9); `started_by` = who sent the message that started the turn (`turn_prompts`: `person`, `agent`, blank when the runner did not say or no message started it: the harness opens a turn on its own for output with none open, and such turns carry no public turn id, and they carry `self_opened`: the first token came under 50 ms after the request, since it is what opens them; their `ttft_ms` and `overhead_ms` are blank and K2 leaves them out, while their offsets and K5 keep them); a steer does not change it. K2, K3 and K5 still read `first_visible_ms`; legacy `calvin_turns` rows for turns without facts |
| `turns_from_events` | the old derivation of `turns` from `calvin_events`, kept for a week after `turns` moved to the copies (gap 3, 12-28) as the way back and for `turns_copies_diff`; same SQL otherwise, so change both | as `turns` |
| `steers` | steer: K6 latency, the gateway receiving the steer → pushed into the running turn; `by` (`person`, `agent`, blank when the runner did not say); `latency_ms` blank when the steer's dispatch is not found | `prompt.pushed` joined to `turn_dispatches` by public turn id (`dispatched_at` − `wait_ms`), its `sent_at` on runners that still stamp it (legacy `steer.delivered`) |
| `visuals` | visual episode (work 063): first render (Bash `command_kinds` browser/media, or the call a visual was posted from) since the turn's previous visual → the next `file.posted` image or video, or `abandoned`; renders and installs in it | `model.block_started`, `tool.completed`, `file.posted` |

Query them like tables (`SELECT … FROM turns WHERE sent_at > …`). Their SQL is
tested over real runner facts in a local ClickHouse
(`scripts/turns-test.py`; `visuals` by `scripts/visuals-test.py`, fixture from `src/dev/telemetry-check.ts --out`);
`scripts/turns_local.py` runs any query over an NDJSON export the same way.

| endpoint | parameters | answers |
|---|---|---|
| `trace` | `trace_id` or `turn` (`tn_…`) | one message's waterfall: the turn's events from gateway, host and runner (`kind = 'event'`) and the session's rows that name no turn inside its window (`kind = 'session'`), with `start_ms`/`end_ms` from `sent_at`, then the turn row (`name = 'turn'`, offsets in `detail`). About 13 s, nearly all of it reading `turns` |
| `session_timeline` | `session_key`, `since?`, `until?` | every event and turn of a session, by either key of a Slack thread (its `cs_` id or `teamId:channel:threadTs`) |
| `kpi_summary` | `since`, `until`, `path?`, `harness?`, `org_id?`, `include_synthetic?` | K1 to K8 per path: p50/p95/p99 and sample counts |
| `compare` | `since`, `until`, `by` (harness, provider, model, surface, substrate, path, or `ctx`: `ctx_tokens` in 0-100k / 100-150k / 150-200k / 200-300k / 300k+ buckets), `include_synthetic?` | K2 to K5, cache hit ratio, tokens, cost and failure ratio by that dimension |
| `slack_by_protocol` | `since`, `until`, `org_id?`, `include_synthetic?` | 084 Q1: Slack K1 to K6 per runner protocol (`v3`, `v4`, `v4+client`) and path, with the journal's cost per v4 turn |
| `slack_chain` | `since`, `until`, `org_id?`, `include_synthetic?` | 029 4.8 (0c): what a person in Slack waits for, each felt moment and each hop, cold, new and warm apart: n, p50/p95/p99, and what is missing, negative or refused |
| `slack_shadow` | `since`, `until`, `writer_since?`, `org_id?`, `include_synthetic?` | 029 S4: the thread writer's shadow calls beside the runner's, per turn: turns and calls missing and extra by method (a Slack turn the writer made no call in is missing from the writer's first fact on, or from `writer_since`. With neither, `writer_start_unknown` counts runner-only turns without marking them missing. Re-read recent windows after late calls arrive, up to six hours past the window), calls out of order, final text blocks whose shown lengths differ, and `ready_lag` (writer ready minus runner's request) p50/p95 by start; checked by `scripts/slack-shadow-test.py` |
| `session_log_cost` | `since`, `until`, `by?` (`org_id`, `session_key`, `surface`), `org_id?` | 084 Q2: journal batches, SessionLog appends, latency, rows, bytes, dupes, refusals, spills |
| `freshness` | `since`, `until`, `org_id?`, `per_turn?`, `include_synthetic?` | 084 Q3: event age at each hop, host → DO → API → wire → opc |
| `http_api` | `since`, `until`, `org_id?`, `by_key?`, `include_synthetic?` | 084 Q4: edge and blue requests by route, method, status: latency, DO and log time, 503s, 429s, long-polls; outages |
| `wire` | `since`, `until`, `org_id?`, `include_synthetic?` | 084 Q5: wire Worker, tickets, connects, refusals, closes, attaches, flush backpressure, samples |
| `recovery` | `since`, `until`, `org_id?` | 084 Q6: gaps, stale epochs, recover alarms, held and replayed writes, adoptions, resends |
| `cli_experience` | `since`, `until`, `org_id?`, `client_version?`, `os?` | 084 Q7: opc's own timings (first output, attach, reconnect, controls, render lag, errors) |
| `interactive_latency` | `since`, `until`, `org_id?`, `include_synthetic?` | 084 Q8: API writes at runner, blue and opc, with Slack K6 for comparison |
| `keys` | `since`, `until`, `org_id?` | 084 Q9: key syncs, revokes, requests still arriving with a revoked key |
| `computer_load` | `since`, `until`, `bucket?` (minutes, 5), `org_id?`, `host_id?` | 084 Q10: peak host, journal, mirror and wire gauges per host and bucket |
| `optimize_checks` | `since`, `until`, `t_<id>?`, `n_<id>?`, `include_synthetic?` | 084 "do we need to optimize?": the four decision checks, value vs threshold and a verdict; defaults from `thresholds.json` `computer_api` |
| `hot_path` | `since`, `until`, `org_id?`, `include_synthetic?` | 150 piece 1 (022 8.2): the five hot-path measures, app beside Slack (first sign, first text, text lag exact and bucketed, item shown, stalls), Slack's write lag and the app's hops, and 184's send → answer and → done in a thread that exists |
| `thread_waits` | `since`, `until`, `org_id?`, `include_synthetic?` | 184: starting a thread (send → answer and → done by whether its typing prepared or woke the computer, its worktrees by where the refs came from) and opening one |
| `page_loads` | `since`, `until`, `org_id?`, `include_synthetic?` | 178: loading the app, from each load's `app.mark` timestamps: navigation → shell, list and thread painted, each placeholder's wait, each request, and loads that never painted |
| `turns_copies_diff` | `since`, `until` | gap 3: turns whose row differs between `turns` (the copies) and `turns_from_events`; empty while the copies hold everything |
| `copies_fill` | `since`, `until` | gap 3: per copy `turns` reads and hour, the source rows its view selects from `calvin_events` against the rows it holds (`missing`); generated by `telemetry/grafana/render.mjs` from the views, like the `calvin-copies-fill` rule (5 min, < 95% for 15 min, bot only) |

Time windows are `since`/`until` (`YYYY-MM-DD hh:mm:ss`, UTC); `from` is a
reserved word in Tinybird templates. Synthetic (canary) traffic is excluded
unless asked for.

## Tokens

None are committed. The three append tokens and `calvin_read` are declared in
the datafiles and created by `tb deploy`; copy them from the workspace UI.

Give each consumer its own token with the narrowest scope, and store it in
that consumer's secret store, never in this repository:

| token | scope | give it to |
|---|---|---|
| `calvin_append_gateway` | append `calvin_events`, `calvin_turns` | the gateway, as its secret `TINYBIRD_APPEND_TOKEN` |
| `calvin_append_collector` | append `calvin_events`, `calvin_turns` | the collector Worker, as its secret `TINYBIRD_APPEND_TOKEN` |
| `calvin_append_edge` | append `calvin_events` only | api-edge (`edge.request`, `billing.*`), as its secret `TINYBIRD_APPEND_TOKEN` in Infisical `/api-edge` |
| `calvin_read` | read both datasources and the endpoints | whoever queries the endpoints, as `TINYBIRD_READ_TOKEN` |
| `<Grafana token>` | `WORKSPACE:READ_ALL` (create by hand) | Grafana's ClickHouse data source, as its password |
| `<deploy token>` | workspace admin | CI, as the secret `TINYBIRD_TOKEN` |

## Fixtures and tests

`fixtures/*.ndjson` are generated by `python3 telemetry/scripts/tinybird-fixtures.py`:
a `new` and a `warm` trace in one thread, a twice-delivered event and turn, a
silent turn, a steer, an abandoned turn and a synthetic canary turn, all dated
2030 so the TTLs never expire them. `tests/*.yaml` hold each endpoint's
expected output; the KPI values in them were computed by hand (linear
interpolation between samples) and then checked by running the SQL.

```bash
tb local start && tb --local build && tb --local test run
```

The work 084 endpoints have no `tests/*.yaml` yet. They are tested in a local
ClickHouse by `scripts/computer-api-test.py` (needs `chdb`), over the runner
fixture copied as a v3 and a v4 session plus hand-made 084 events, with every
value computed by hand; it also runs every panel and rule query of
`../grafana` and checks that `optimize_checks` defaults match `thresholds.json`:

```bash
python3 telemetry/tinybird/scripts/computer-api-test.py
```

For `slack_shadow`, both writers must mark text offsets as `offset_unit=shown`. Older runner rows include
text still held by the filter. Turns with unmarked text count under `unmarked_text` and hold the gate.
A call can cross a block boundary without recording the earlier block's end, so only a shared final block
with identifiable ends gets a length comparison. Different final blocks fail parity. An ambiguous end
holds the gate. Non-final blocks count as `not compared` for end parity.

Offsets name positions given to each side. The runner records text released to Segment and the writer
records text given to the fold. The call itself can carry fewer characters and a later call can release
the held suffix. For example, the fold can receive three units and send two. Only a sum of same-block
writer `text_chars` exceeding that block’s last offset fails the count check. A write explicitly spanning
blocks has no per-block count and contributes nothing to this lower bound.

When a write crosses blocks, its positions start in the first block and end in the last.
The writer includes text recovered at completion, even if the block arrived without a live delta.
Both sides count a block as it is shown: blank lines that lead it and a `<no-reply/>` are in neither offset,
and a block that shows nothing is named by no write.
The two line breaks between adjacent text blocks count toward the write size but neither block’s offset.

Known false `text differ`: when one side appends two blocks apart and the other recovers both whole in one
append that spans them, the row reads two calls missing, one extra and `text differ` on equal text. It needs
every delta of the first block lost.

The 600 ms clock can split an append into two. For order and call counts, both A/A and shadow
compare consecutive `chat.appendStream` calls ending in the same block as one run. The `appends`
rows show the raw counts for runner and writer. A different block or intervening method starts another
run. Every cut still contributes to the text comparison.

An append that carries text is counted in its own `calls` row, `chat.appendStream with text`, apart from an
append that carries none. Which call takes a piece of text (the start, an append or the stop) is the clock's
doing, so `slack_gate.py` does not count a write missing or extra in that row as a difference where every
`text` row is clean and the close (`stream`, `last_text`) does not rise. Text that no call carries shows in
`text`, and an append without text that one side did not make is a difference as before.

The `text` lag averages the writer's added wait over the UTF-16 positions observed on both sides of a turn.
Each pair of adjacent cuts contributes its width times the difference in request times of the writes
covering those positions. The nearest covering offset wins even if a later write was requested earlier.
For example, sending 175 instead of 179 units on the first write and catching up 600 ms later adds 4 ms
on average over 600 units. Each turn then contributes one sample to p50 and p95. The gate also judges
`first_text` and `last_text` independently. The worst single-character delay per turn has its own A/A bar.

A single-write stall is distinguishable from cut jitter only above one tick. Moving four units across
a 600 ms tick and delaying one of 30 writes by 600 ms can both give a 600 ms worst delay. A delay on
every write also raises the mean, first and last times. The gate judges p50 and p95 across turns.
A stall affecting fewer than 5% of turns can appear only in the printed maximum.

`scripts/slack_gate.py` prints design 029 4.8's gate table per cohort from `slack_chain` and `slack_shadow`, run as
they are in `endpoints/`: over an events file (a replay's telemetry, in a local ClickHouse) or over production (read
only, `TINYBIRD_READ_TOKEN`), so replayed and production turns land in the same rows. A rise is a `ready_lag` p50 or
p95 above the runner's writer against itself in a second run of the same replay (`--aa NAME=SOURCE`), above zero where
there is none. A positive delay within a single A/A allowance holds. Repeat `--aa NAME=SOURCE` with an independent
replay to confirm it. Both bars appear in argument order and the stricter one applies. Use identical input order,
turn sequences and block structure. Mismatched counts or ordering, unknown writer start and incomplete lag all hold.
It exits non-zero unless every cohort passes (at least 20 turns with calls on both sides, no rise, no
parity difference, nothing held) and every felt moment has samples across the run (acknowledgment and model receipt use only the runner side). Its check is `scripts/slack-gate-test.py`,
beside `scripts/slack-shadow-test.py` for the pipe (both need `chdb` and `tornado`):

```bash
python3 -I telemetry/tinybird/scripts/slack_gate.py --since '2026-12-28 00:00:00' --until '2026-12-29 00:00:00' \
    warm=warm.ndjson production=production
```
