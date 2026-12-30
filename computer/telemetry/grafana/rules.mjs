// Grafana alert rules (work 054, "Dashboards and alerts"), in Grafana's file
// provisioning format. KPI rules come from telemetry/thresholds.json; the
// failure, absence and pipeline rules are fixed here; the computer API rules
// (work 084) come from computer-api.mjs and thresholds.json `computer_api`.
//
// Invariants: every query returns one numeric `value` (or one per `host_id`);
// percentile and ratio rules return no row below their minimum sample count
// (no data, state OK: a gap that alerts nobody, not a healthy-looking 0); absence rules treat no data as firing and also notify by
// email (label `email: "true"`), since the SRE bot they go to runs on the product. Rules only the SRE bot can act on
// carry `route: "bot"`: never emailed (provision.mjs). Rules on trial carry `route: "shadow"`: evaluated, kept in Grafana's state
// history, sent to nobody, until their first day has been compared with what happened. Rules that stay firing for one
// stuck session carry `notify: "once"`: the bot hears when it starts and ends, not every 4 h in between.

import { computerApiRules } from './computer-api.mjs';
import { deliveryRules, outsideRules } from './delivery.mjs';
import { fillSql } from './copies.mjs';
import { EVENTS, kpiRuleSql, KPI } from './sql.mjs';

export const DATASOURCE_UID = 'calvin-tinybird';
const DASH = '/d/calvin-speed';
const TRACES = '/d/calvin-traces';

const H = (h) => h * 3600;
export function rule({ uid, title, sql, op = 'gt', value, window = H(1), forDur = '0s', keepFiring, noData = 'OK', onError = 'Error', email = false, botOnly = false, shadow = false, once = false, summary, panel = DASH }) {
  return {
    uid,
    title,
    condition: 'C',
    data: [
      {
        refId: 'A',
        relativeTimeRange: { from: window, to: 0 },
        datasourceUid: DATASOURCE_UID,
        model: { refId: 'A', editorType: 'sql', format: 1, queryType: 'table', rawSql: sql },
      },
      { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'reduce', expression: 'A', reducer: 'last' } },
      {
        refId: 'C',
        datasourceUid: '__expr__',
        model: { refId: 'C', type: 'threshold', expression: 'B', conditions: [{ evaluator: { type: op, params: [value] } }] },
      },
    ],
    noDataState: noData,
    execErrState: onError,
    for: forDur,
    ...(keepFiring ? { keep_firing_for: keepFiring } : {}),
    annotations: {
      summary,
      description: `Value {{ $values.B.Value }}. Slowest traces: ${TRACES}; runbook: work 054, "Operator runbook"`,
      __dashboardUid__: panel.replace('/d/', ''),
    },
    labels: { team: 'calvin', ...(email ? { email: 'true' } : {}), ...(botOnly ? { route: 'bot' } : {}), ...(shadow ? { route: 'shadow' } : {}), ...(once ? { notify: 'once' } : {}) },
  };
}

const kpiRules = (thresholds) =>
  thresholds.map((t) =>
    rule({
      uid: `calvin-${t.kpi.toLowerCase()}-${t.path === '*' ? 'all' : t.path}${t.harness === '*' ? '' : `-${t.harness}`}`,
      title: `${t.kpi} ${KPI[t.kpi].title} p95${t.path === '*' ? '' : ` (${t.path})`} > ${t.threshold_ms} ms`,
      sql: kpiRuleSql(t),
      value: t.threshold_ms,
      window: H(t.window_h),
      forDur: t.for,
      summary: `${KPI[t.kpi].title} p95 over ${t.window_h} h is above ${t.threshold_ms} ms (budget ${t.budget_ms} ms, n >= ${t.min_n}).`,
    }),
  );

const recent = (minutes) => `occurred_at > now() - INTERVAL ${minutes} MINUTE`;

const fixedRules = () => [
  rule({
    uid: 'calvin-k7-failures',
    title: 'K7 turn failures > 1%',
    // From `turn.ended` events, not the `turns` pipe: `turns` derives every turn ever before filtering (~9 vCPU-s and 4 GB per
    // evaluation, 2026-12-28); this reads one hour of events. Same firing hours as the `turns` form on 2026-12-14 to 12-28.
    sql: `SELECT (t.failed + a.n) / (t.n + a.n) AS value FROM
  (SELECT count() AS n, countIf(outcome = 'failed') AS failed FROM ${EVENTS(['turn.ended'], recent(60))}) AS t,
  (SELECT count() AS n FROM ${EVENTS(['turn.abandoned'], recent(60))}) AS a
WHERE t.n + a.n >= 20`,
    value: 0.01,
    forDur: '1h',
    summary: 'More than 1% of turns failed or were abandoned in the last hour.',
  }),
  rule({
    uid: 'calvin-k7-lost',
    title: 'K7 a queued job failed or a turn was abandoned',
    sql: `SELECT count() AS value FROM ${EVENTS(['queue.failed', 'turn.abandoned'], recent(15))}`,
    value: 0,
    window: 900,
    summary: 'A gateway job gave up, or a runner died mid-turn (turn.abandoned).',
  }),
  rule({
    uid: 'calvin-no-host',
    title: 'Dispatch parked with no host',
    sql: `SELECT count() AS value FROM (
  SELECT dispatch_id, maxIf(occurred_at, event_name = 'dispatch.parked') AS parked, maxIf(occurred_at, event_name = 'dispatch.sent') AS sent
  FROM ${EVENTS(['dispatch.parked', 'dispatch.sent'], recent(15), true)} GROUP BY dispatch_id)
WHERE parked > toDateTime64(0, 3) AND sent < parked AND parked < now() - INTERVAL 60 SECOND`,
    value: 0,
    window: 900,
    // Also by email: the SRE bot's own turns wait in the same queue when its host is gone.
    // One failed read (e.g. a Tinybird 429) must not email a person: keep the last state. A rule that stays unreadable
    // is caught by calvin-delivery-rules-failing (failures every minute keep its 5-minute rate above 0 for 30 min).
    onError: 'KeepLast',
    email: true,
    summary: 'A message is waiting for a host that is not connected (dispatch.parked without a later dispatch.sent within 60 s).',
  }),
  // A person waiting on an app or opc message (work 216, review of 2026-12-28): from receipt (`dispatch.sent` minus its
  // `wait_ms`) to the host's answer (`dispatch.replied`), or to now while there is none. Both rows are the gateway's, so
  // late host telemetry cannot fire it. The runner answers when it takes the turn, also when it queues it behind the
  // session's own running turn, so that wait does not count. Not covered: Slack (its `dispatch.sent` has no `via` yet),
  // a message that never reaches a host (calvin-no-host, 60 s), a turn taken and never answered.
  // Replay 2026-12-21 to 12-28: 142 person messages, p99 40 s; over 20 s only in the 12-27 22:49-23:29 overload.
  rule({
    uid: 'calvin-person-wait',
    title: 'A person waited over 20 s for the runner to take their message (app, opc)',
    sql: `SELECT s.org_id AS org_id, count() AS value FROM
  (SELECT dispatch_id, any(org_id) AS org_id, min(occurred_at - toIntervalMillisecond(JSONExtractInt(data, 'wait_ms'))) AS rcv
    FROM ${EVENTS(['dispatch.sent'], recent(40))}
    WHERE JSONExtractString(data, 'method') = 'turns.send' AND JSONExtractString(data, 'via') IN ('app', 'opc') GROUP BY dispatch_id) AS s
  LEFT JOIN (SELECT dispatch_id, min(occurred_at) AS rep FROM ${EVENTS(['dispatch.replied'], recent(40))} GROUP BY dispatch_id) AS r
  ON r.dispatch_id = s.dispatch_id
WHERE s.rcv > now() - INTERVAL 30 MINUTE AND dateDiff('millisecond', s.rcv, if(r.rep > s.rcv, r.rep, now())) > 20000
GROUP BY org_id`,
    value: 0,
    window: 2400,
    shadow: true,
    summary:
      'An app or opc message waited over 20 s in the last 30 min before the runner took it, per organization. Slack is not covered: quiet here says nothing about Slack.',
  }),
  rule({
    uid: 'calvin-k8-rate-limited',
    title: 'K8 frontend rate limiting',
    sql: `SELECT countIf(JSONExtractBool(data, 'rate_limited')) AS value FROM ${EVENTS(['surface.call'], recent(5), true)}`,
    value: 0,
    window: 300,
    forDur: '5m',
    summary: 'The frontend API (Slack) is rate-limiting Calvin.',
  }),
  rule({
    uid: 'calvin-k8-errors',
    title: 'K8 frontend API errors > 1%',
    // Errors from at least two sessions: one session whose channel is gone (channel_not_found on every post) otherwise holds it
    // firing for hours (replay 2026-12-14 to 12-28: 8 episodes; 1 with this, two sessions of one org).
    // From `surface.call` events, not `turns` (see K7 failures).
    sql: `SELECT countIf(error) / count() AS value FROM
  (SELECT session_key, JSONExtractString(data, 'status') = 'error' AS error FROM ${EVENTS(['surface.call'], recent(60))})
HAVING count() >= 100 AND uniqExactIf(session_key, error) >= 2`,
    value: 0.01,
    forDur: '30m',
    summary: 'More than 1% of frontend API calls failed in the last hour.',
  }),
  // Telemetry coverage (work 216): fields that came back with reply speed on 2026-12-28 14:03 UTC must stay filled.
  // A turn counts only once the gateway's dispatch matched it (`dispatched_at`): turns the harness opens by itself have
  // no dispatch and are blank on purpose, and so is `shown_ms` on a turn that never answered, so it is not watched.
  rule({
    uid: 'calvin-coverage-blank-fields',
    title: 'Coverage: dispatched turns with blank shown_source or started_by > 10%',
    // Reads `turns` (~9 s per evaluation): hourly group. Dry run 2026-12-28 14:03-14:15: 25 dispatched turns, 0 blank.
    sql: `SELECT countIf(shown_source = '' OR started_by = '') / count() AS value FROM
  (SELECT shown_source, started_by FROM turns WHERE sent_at > now() - INTERVAL 3 HOUR AND sent_at > '2026-12-28 14:03:00'
    AND dispatched_at IS NOT NULL ORDER BY sent_at DESC LIMIT 1 BY turn_id)
HAVING count() >= 20`,
    value: 0.1,
    window: H(3),
    botOnly: true,
    summary: 'More than 10% of dispatched turns in the last 3 h have no shown_source or started_by.',
  }),
  // The blank-fields check's blind spot: if the dispatch join breaks, it has no turns and goes quiet. From raw events
  // (0.5 s per evaluation).
  rule({
    uid: 'calvin-coverage-dispatch-join',
    title: 'Coverage: started turns with no matching dispatch > 20%',
    // Dry run 2026-12-26 14:00 to 12-28 14:15, hourly: 3,560 ids, 2 orphans, never more than 1 in an hour.
    sql: `SELECT countIf(id NOT IN (SELECT dispatch_id FROM ${EVENTS(['dispatch.sent'], recent(120))})) / count() AS value FROM
  (SELECT DISTINCT JSONExtractString(data, 'public_turn_id') AS id FROM ${EVENTS(['turn.started'], recent(60))}
    WHERE JSONExtractString(data, 'public_turn_id') != '')
HAVING count() >= 20`,
    value: 0.2,
    botOnly: true,
    summary: 'More than 20% of turns started in the last hour have no gateway dispatch.sent with their public_turn_id.',
  }),
  // `turns` reads copies its materialized views fill (work 216 gap 3). A view that stops copying leaves `turns` quiet, not
  // broken, and the rules on `turns` see no data (state OK). The filters come from the views (copies.mjs). No sample
  // minimum: copies hold exactly their source, and the trace copy sees a few rows an hour. Always one row: 1 when no
  // copy had a source row, so no data means the query failed. ~0.3 s per evaluation (2026-12-28).
  // Dry run 2026-12-21 15:00 to 12-28 15:00, hourly, any source row: every copy held every source row, never fired.
  rule({
    uid: 'calvin-copies-fill',
    title: 'Copies: a copy turns reads holds < 95% of its source rows in the last hour',
    sql: `SELECT if(count() = 0, 1, min(copied / source)) AS value FROM
  (SELECT copy, sum(source) AS source, sum(copied) AS copied FROM (${fillSql('occurred_at > now() - INTERVAL 60 MINUTE')}) GROUP BY copy HAVING source > 0)`,
    op: 'lt',
    value: 0.95,
    forDur: '15m',
    noData: 'Alerting',
    botOnly: true,
    summary:
      "A copy `turns` reads (turn_runner_events, turn_trace_events, turn_dispatches, turn_origins, turn_prompts, turn_starts) is missing over 5% of the last hour's events: its view stopped copying, and `turns` looks quiet. Find it with the copies_fill endpoint.",
  }),
  rule({
    uid: 'calvin-canary-missing',
    title: 'Canary: no completed synthetic turn in 25 min',
    sql: `SELECT count() AS value FROM ${EVENTS(['turn.ended'], recent(25), true)} WHERE synthetic AND outcome = 'completed'`,
    op: 'lt',
    value: 1,
    window: 1500,
    noData: 'Alerting',
    email: true,
    summary: 'The canary has not completed a turn in 25 minutes: Calvin, or the telemetry pipeline, is down.',
  }),
  rule({
    uid: 'calvin-canary-failing',
    title: 'Canary: two synthetic failures in a row',
    sql: `SELECT countIf(outcome = 'failed') AS value FROM (SELECT outcome FROM turns WHERE synthetic AND sent_at > now() - INTERVAL 1 HOUR ORDER BY sent_at DESC LIMIT 1 BY turn_id LIMIT 2)`,
    value: 1,
    email: true,
    summary: 'The last two canary turns failed.',
  }),
  rule({
    uid: 'calvin-telemetry-drops',
    title: 'Telemetry loss > 1% of events',
    sql: `SELECT sumIf(JSONExtractUInt(data, 'count'), event_name = 'telemetry.dropped' AND JSONExtractString(data, 'reason') != 'duplicate_delivery') / count() AS value
FROM (SELECT * FROM calvin_events WHERE ${recent(60)} LIMIT 1 BY event_id)
HAVING count() >= 100`,
    value: 0.01,
    forDur: '15m',
    summary: 'Emitters, hosts or the collector dropped more than 1% of telemetry in the last hour (see telemetry.dropped by reason).',
    panel: '/d/calvin-reliability',
  }),
  rule({
    uid: 'calvin-telemetry-gaps',
    title: 'Telemetry: host batches missing',
    sql: `SELECT sum(missing) AS value FROM (
  SELECT host_id, JSONExtractString(data, 'host_boot_id') AS boot, max(JSONExtractUInt(data, 'batch_seq')) - min(JSONExtractUInt(data, 'batch_seq')) + 1 - uniqExact(JSONExtractUInt(data, 'batch_seq')) AS missing
  FROM ${EVENTS(['telemetry.batch'], recent(60), true)} GROUP BY host_id, boot)`,
    value: 0,
    forDur: '15m',
    summary: "A host's batch sequence has gaps: batches were lost between the host and Tinybird.",
    panel: '/d/calvin-reliability',
  }),
  rule({
    uid: 'calvin-telemetry-dark-dispatch',
    title: 'Telemetry: dispatches with no runner events',
    // By session, not by message. An API or CLI session's runner writes the session id, so any row of it clears the session.
    // A Slack thread's two sides have not always written one key (the runner the session id since protocol 9, the gateway
    // since design 029 0b, the Slack key before), so across a rollout a message's public id is the only join:
    // one message of the session named by a runner clears it. A runner from before `prompt.pushed` carried
    // `public_turn_id` says nothing of a steer's id, so a Slack session whose only dispatch in the window is such a steer
    // fires falsely (two such steers in production in the 72 h to 2026-12-27; none alone in its window).
    sql: `SELECT count() AS value FROM (
  SELECT session_key FROM ${EVENTS(['dispatch.sent'], 'occurred_at BETWEEN now() - INTERVAL 60 MINUTE AND now() - INTERVAL 5 MINUTE', true)}
  WHERE JSONExtractString(data, 'method') = 'turns.send'
    AND session_key NOT IN (SELECT session_key FROM calvin_events WHERE ${recent(70)} AND service_name = 'runner')
  GROUP BY session_key
  HAVING countIf(dispatch_id IN (SELECT JSONExtractString(data, 'public_turn_id') FROM calvin_events WHERE ${recent(70)} AND service_name = 'runner')) = 0)`,
    value: 0,
    forDur: '15m',
    summary: 'Messages reached a host (dispatch.sent) but no runner telemetry arrived for their sessions.',
    panel: '/d/calvin-reliability',
  }),
  // No host-silent rule: hosts are per org and stop for good when an org goes (replay 2026-12-14 to 12-28: 6 hosts, each a
  // clean host.disconnected, each alerting for a day). A message waiting for a host that does not come is calvin-no-host.
  rule({
    uid: 'calvin-gateway-down',
    title: 'Gateway down',
    sql: `SELECT if(countIf(service_name = 'gateway') = 0 AND (countIf(event_name = 'host.sample' AND NOT JSONExtractBool(data, 'gateway_connected')) > 0
  OR maxIf(JSONExtractFloat(data, 'since_gateway_message_s'), event_name = 'host.sample') > 300), 1, 0) AS value
FROM calvin_events WHERE ${recent(5)}`,
    value: 0,
    window: 300,
    noData: 'Alerting',
    // One failed read (e.g. a Tinybird 429) must not email a person: keep the last state. A rule that stays unreadable
    // is caught by calvin-delivery-rules-failing (failures every minute keep its 5-minute rate above 0 for 30 min).
    onError: 'KeepLast',
    email: true,
    summary: 'No gateway events for 5 minutes while hosts report the gateway connection down or stale.',
    panel: '/d/calvin-hosts',
  }),
  rule({
    uid: 'calvin-pipeline-silent',
    title: 'Telemetry pipeline silent',
    sql: `SELECT count() AS value FROM calvin_events WHERE ${recent(10)}`,
    op: 'lt',
    value: 1,
    window: 600,
    noData: 'Alerting',
    // One failed read (e.g. a Tinybird 429) must not email a person: keep the last state. A rule that stays unreadable
    // is caught by calvin-delivery-rules-failing (failures every minute keep its 5-minute rate above 0 for 30 min).
    onError: 'KeepLast',
    email: true,
    summary: 'No telemetry rows at all for 10 minutes: the collector, Tinybird ingestion or every emitter is down.',
    panel: '/d/calvin-reliability',
  }),
  ...['runner_version', 'gateway_version'].map((v) =>
    rule({
      uid: `calvin-deploy-regression-${v.split('_')[0]}`,
      title: `Deploy regression: K3 on the newest ${v} > 1.3x the previous`,
      // Synthetic turns included for volume; versions ordered by first appearance, since idle runners keep old code for hours.
      // Warm turns only, and 30 measured turns on both versions: a new version's first turns start runners cold, so over all
      // paths every rollout looked like a regression (replay 2026-11-12 to 11-26: 10 episodes; 0 with this).
      sql: `SELECT argMax(p95, first_seen) / greatest(argMin(p95, first_seen), 1) AS value FROM (
  SELECT ${v} AS version, min(sent_at) AS first_seen, countIf(overhead_ms IS NOT NULL) AS n, quantile(0.95)(overhead_ms) AS p95
  FROM (SELECT * FROM turns WHERE sent_at > now() - INTERVAL 14 DAY AND outcome != 'silent' AND path = 'warm' LIMIT 1 BY turn_id)
  GROUP BY version ORDER BY first_seen DESC LIMIT 2)
HAVING count() = 2 AND min(n) >= 30`,
      value: 1.3,
      window: H(24 * 14),
      summary: `Calvin overhead p95 on the newest ${v} is more than 1.3x the previous version's.`,
    }),
  ),
];

// Error rates (work 216, work/216-assets/error-rates.md; Igor 2026-12-28: no fixed percentages). Traffic is small (about
// 6,000 turns a week), so an hour's ratio is noise. Each rule asks one of two things:
// - spike: more failing sessions in the window than the 7 days before it make plausible. A session counts once, however
//   often it fails (its turns are not independent: one session's burst is the repeat rule's). Expected = sessions active
//   in the window x the share of active (session, window-length bucket) pairs that failed in the 7 days before the window
//   (the window itself excluded), clamped to [floor, 1%] so a bad week cannot become normal. Fires at >= 3 failing sessions and
//   P(X >= x | Poisson) < 0.001. No baseline (nothing in the 7 days) returns no row: NoData, blind, not the floor.
// - repeat: one session failing again and again (per session, labelled with it).
// A slow rise is not an alert: the daily look reports failures per turn and per session by cause against 0.1%.
const poisson = (x, l) => `1 - arraySum(arrayMap(k -> exp(-${l} + k * log(${l}) - lgamma(k + 1)), range(toUInt32(${x}))))`;
const spikeSql = ({ names, fail, minutes, lo, hi, extra = '' }) => `SELECT if(x >= 3 AND ${poisson('x', 'l')} < 0.001, x, 0) AS value FROM (
  SELECT uniqExactIf(session_key, recent AND fail) AS x,
    uniqExactIf(session_key, recent) * least(greatest(uniqExactIf(pair, NOT recent AND fail) / uniqExactIf(pair, NOT recent), ${lo}), ${hi}) AS l
  FROM (SELECT occurred_at > now() - INTERVAL ${minutes} MINUTE AS recent, ${fail} AS fail, session_key,
      (session_key, intDiv(toUnixTimestamp(occurred_at), ${minutes * 60})) AS pair
    FROM ${EVENTS(names, `occurred_at > now() - INTERVAL ${7 * 1440 + minutes} MINUTE AND session_key != ''${extra}`)})
  HAVING uniqExactIf(pair, NOT recent) > 0)`;
// Credit refusals (opencomputer#1834: error_code 'credits') are not failures of ours: the daily look lists them per org.
const TURN_FAILED = "(event_name = 'turn.abandoned' OR (outcome = 'failed' AND error_code != 'credits'))";
const STATUS_503 = "JSONExtractInt(data, 'status') = 503";

const errorRateRules = () => [
  rule({
    uid: 'calvin-turn-spike',
    title: 'Turns failing in more sessions than usual',
    // Waits for #1834 (credits). Replay 12-14 to 12-28 (credits as openrouter authentication_failed): no firing; no hour
    // had 3 failing sessions. Session-hours failing in the baseline: median 0, max 1.3% (the 1% ceiling changes no firing).
    sql: spikeSql({ names: ['turn.ended', 'turn.abandoned'], fail: TURN_FAILED, minutes: 60, lo: 0.001, hi: 0.01 }),
    value: 0,
    window: H(1) + 7 * 86400,
    noData: 'NoData',
    shadow: true,
    summary: 'Turns failed (or were abandoned) in more sessions this hour than the past week makes plausible (p < 0.001, >= 3 sessions). Credit refusals are not counted.',
  }),
  rule({
    uid: 'calvin-turn-repeat',
    title: 'One session: 3 or more failed turns in an hour',
    // Waits for #1834. Replay: once, 12-28 00:20 (cs_rezavmxax106rtzd, 7 Anthropic rate limits); the current k7-failures missed it.
    sql: `SELECT session_key, any(org_id) AS org_id, count() AS value FROM ${EVENTS(['turn.ended', 'turn.abandoned'], recent(60))}
WHERE ${TURN_FAILED} AND session_key != '' GROUP BY session_key`,
    value: 2,
    shadow: true,
    summary: 'One session had 3 or more failed or abandoned turns in the last hour: one person is getting no answers. Credit refusals are not counted.',
  }),
  rule({
    uid: 'calvin-surface-repeat',
    title: 'One session: surface calls failing for 15 minutes or more',
    // Replaces k8-errors. A session whose calls fail in 3 or more five-minute buckets of the last hour (a fault that
    // persists, not a burst); kept firing 12 h across quiet gaps, and told once. Replay: 4 episodes (k8-errors: 2) —
    // cs_8e6spdaq8vfd1h47 posting to a deleted channel 3,379 times (twice: it went quiet for 38 h), cs_6bbetxx8v0jtpb4v,
    // and one Slack thread with message_not_in_streaming_state (12-17, unsure).
    sql: `SELECT session_key, any(org_id) AS org_id, uniqExact(toStartOfFiveMinutes(occurred_at)) AS value FROM ${EVENTS(['surface.call'], recent(60))}
WHERE JSONExtractString(data, 'status') = 'error' AND session_key != '' GROUP BY session_key`,
    value: 2,
    keepFiring: '12h',
    once: true,
    shadow: true,
    summary: 'A session has had surface (Slack) calls failing for 15 minutes or more in the last hour; see the error code in the trace.',
  }),
  rule({
    uid: 'calvin-api-503-spike',
    title: 'Computer API: 503s in more sessions than usual',
    // Replaces api-api-503-ratio, which never fired in 14 days and missed the 12-25 16:27-17:27 outage. Replay: once,
    // 12-25 17:10-17:35 (6 sessions). Session-15-min pairs with a 503 in the baseline: median 0.23%, max 0.76%.
    sql: spikeSql({ names: ['httpapi.request'], fail: STATUS_503, minutes: 15, lo: 0.0001, hi: 0.01 }),
    value: 0,
    window: 900 + 7 * 86400,
    noData: 'NoData',
    shadow: true,
    summary: 'The computer API answered 503 computer_unavailable to more sessions in 15 minutes than the past week makes plausible (p < 0.001, >= 3 sessions): hosts are not connected.',
  }),
  rule({
    uid: 'calvin-api-503-repeat',
    title: 'Computer API: one session refused 3 or more times in 15 minutes',
    // Replay: 11 sessions in 6 notifications (grouped by rule): 12-25 outage (6 sessions, real), 12-26 16:03 (10 in 23 s,
    // real), 12-24 20:35 (6, after a host reconnect, unsure), 12-17 01:35, 12-23 20:15 (3 each, unsure).
    sql: `SELECT session_key, any(org_id) AS org_id, count() AS value FROM ${EVENTS(['httpapi.request'], recent(15))}
WHERE ${STATUS_503} AND session_key != '' GROUP BY session_key`,
    value: 2,
    window: 900,
    shadow: true,
    summary: 'One session was refused with 503 computer_unavailable 3 or more times in 15 minutes: a person turned away.',
  }),
];

// A Slack message to us lost, or refused without a word (work 216). Read from the gateway's `slack.delivery` (the edge,
// one per request Slack sent) and the Slack actor's `message.handled` (one per message that reached its queue), joined
// on `surface_event_id`. Per organization, any count above 0:
// - unsettled: a message delivery the edge accepted, or failed to hand over after Slack already had its 200, with no
//   `message.handled` for that event. Handled rows are looked for from an hour before the window, since a redelivery of
//   a message already handled writes none. Only `kind` message|mention: stop and member-left are accepted and never handled.
// - settled badly: `failed` for any reason but `gave_up` (the queue giving up also emits `queue.failed`, which
//   calvin-k7-lost reports every minute; one incident, one alert), however addressed; `refused` for a reason the person is not told
//   (only not_member, forbidden and inbox_full answer them; the rest only log a warning); or a DM or mention `ignored`
//   for anything but the twin of a mention (`duplicate`) or no text (`empty`).
// The window ends LOST_LAG_S ago: the handled row's own delay plus gateway rows' arrival delay.
export const LOST_LAG_S = 180;
const LOST_WINDOW_S = 900;
const lostWindow = (lagS, widthS) => `occurred_at > now() - INTERVAL ${lagS + widthS} SECOND AND occurred_at <= now() - INTERVAL ${lagS} SECOND`;
const field = (k) => `JSONExtractString(data, '${k}')`;
export const lostSql = (lagS = LOST_LAG_S, widthS = LOST_WINDOW_S) => `SELECT org_id, count() AS value FROM (
  SELECT org_id FROM ${EVENTS(['slack.delivery'], lostWindow(lagS, widthS))}
  WHERE ${field('route')} = 'events' AND ${field('kind')} IN ('message', 'mention') AND ${field('result')} IN ('accepted', 'failed')
    AND ${field('surface_event_id')} != ''
    AND ${field('surface_event_id')} NOT IN (SELECT ${field('surface_event_id')} FROM ${EVENTS(['message.handled'], `occurred_at > now() - INTERVAL ${lagS + widthS + 3600} SECOND`)})
  UNION ALL
  SELECT org_id FROM ${EVENTS(['message.handled'], lostWindow(lagS, widthS))}
  WHERE (${field('result')} = 'failed' AND ${field('reason')} != 'gave_up')
    OR (${field('result')} = 'refused' AND ${field('reason')} NOT IN ('not_member', 'forbidden', 'inbox_full'))
    OR (${field('addressed')} IN ('dm', 'mention') AND ${field('result')} = 'ignored' AND ${field('reason')} NOT IN ('duplicate', 'empty'))
) GROUP BY org_id`;

const lostRules = () => [
  rule({
    uid: 'calvin-slack-lost',
    title: 'Slack: a message to us lost or refused without a word',
    sql: lostSql(),
    value: 0,
    window: LOST_LAG_S + LOST_WINDOW_S + 3600,
    botOnly: true,
    once: true,
    shadow: true,
    summary: 'A Slack message to us got no answer: lost before the Slack actor handled it, failed in it (a queue give-up is reported by calvin-k7-lost), refused without telling the person, or a DM or mention ignored. Per organization; see message.handled and slack.delivery by surface_event_id.',
  }),
];

/** The provisioning document: one folder, groups by evaluation interval. */
export function renderRules(thresholds, api = []) {
  const group = (name, interval, rules) => ({ orgId: 1, name, folder: 'Calvin', interval, rules });
  const fixed = [...fixedRules(), ...errorRateRules(), ...lostRules()];
  const fast = new Set(['calvin-person-wait', 'calvin-no-host', 'calvin-k8-rate-limited', 'calvin-gateway-down', 'calvin-pipeline-silent', 'calvin-k7-lost']);
  // Slow trends that must read the `turns` pipe, which derives every turn ever on each read (~9 vCPU-s per evaluation,
  // 2026-12-28): hourly, not every 5 minutes. K5's 'for: 1h' still means two evaluations in a row.
  const slow = new Set(['calvin-k5-all', 'calvin-coverage-blank-fields', 'calvin-deploy-regression-runner', 'calvin-deploy-regression-gateway']);
  const kpis = [...kpiRules(thresholds), ...fixed.filter((r) => !fast.has(r.uid) && !r.uid.startsWith('calvin-canary'))];
  return {
    apiVersion: 1,
    groups: [
      group('calvin-kpis', '5m', kpis.filter((r) => !slow.has(r.uid))),
      group('calvin-slow', '1h', kpis.filter((r) => slow.has(r.uid))),
      group('calvin-absence', '1m', [...fixed.filter((r) => fast.has(r.uid) || r.uid.startsWith('calvin-canary'))]),
      ...(api.length ? [group('calvin-computer-api', '5m', computerApiRules(api, rule))] : []),
      group('calvin-delivery', '1m', [...deliveryRules(), ...outsideRules()]),
    ],
  };
}
