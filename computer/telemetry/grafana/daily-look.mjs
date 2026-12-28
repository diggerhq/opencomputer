// Checks for the daily look: rules that are not alerts (they do not mean a user is hurt now, or they read `turns`),
// run over the past day from their definitions in alerting/rules.json, with the rule's own limit.
// Review of 2026-12-28 (work 216): moved out of the loaded set by provision.mjs.
//
//   GRAFANA_TOKEN=… node telemetry/grafana/daily-look.mjs [--hours 24]
//
// Each check runs as of points across the window, one query at a time: `now()` becomes the point and every
// `col > now() - INTERVAL …` gets the upper bound `col <= point`. Points are an hour apart, or the check's own window
// apart when that is longer (k5 and blank-fields read `turns` over 3 h). After each query it waits three times as long
// as the query took, so the Tinybird vCPU budget the alert rules share stays free.
// Prints one line per check: OVER (a point over the limit), BLIND (no data or a failed query at some point: silence is
// not health), or ok; then points over the limit, the worst value and when, and the latest value. Exit 0 either way.
// Then the failure rates (work 216, work/216-assets/error-rates.md): per turn and per session, by cause, over the day and the
// 7 days to the end of the window, against the 0.1% target. A slow rise shows here, not as an alert. Credit refusals are
// their own line (those people got no answer either), with the orgs refused; then computer API 503s and surface errors.
import { readFileSync } from 'node:fs';
import { EVENTS } from './sql.mjs';

const DAILY = `
  k1-all k5-all telemetry-drops api-api-gaps-1h api-wire-refused-5m
  coverage-blank-fields coverage-dispatch-join copies-fill
`.trim().split(/\s+/).map((n) => `calvin-${n}`);

// Windows to read instead of the rule's. A count's limit scales with its window (wire refusals: 5 min would miss most
// of the hour between points). K1 reads the whole day at once: ack.done is too sparse (under 150 a day since 12-22)
// for the rule's 20 per hour.
const WIDEN = { 'calvin-api-wire-refused-5m': { to: 3600, count: true }, 'calvin-k1-all': { to: 86400 } };

const GRAFANA = process.env.GRAFANA_URL ?? 'https://opencomputer.grafana.net';
const hoursArg = process.argv.indexOf('--hours');
const HOURS = hoursArg > 0 ? Number(process.argv[hoursArg + 1]) : 24;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const UNIT = { SECOND: 1, MINUTE: 60, HOUR: 3600, DAY: 86400 };

export function asOf(sql, at, widenTo) {
  const t = `toDateTime64('${at}', 3)`;
  return sql
    .replace(/(\b[a-z_]+) > now\(\) - INTERVAL (\d+) (SECOND|MINUTE|HOUR|DAY)\b/g, (_, col, n, unit) => {
      const s = widenTo && Number(n) * UNIT[unit] < widenTo ? widenTo : Number(n) * UNIT[unit];
      return `${col} > ${t} - INTERVAL ${s} SECOND AND ${col} <= ${t}`;
    })
    .replaceAll('now()', t);
}

async function rows(sql) {
  const res = await fetch(`${GRAFANA}/api/ds/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.GRAFANA_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      queries: [{ refId: 'A', datasource: { uid: 'calvin-tinybird' }, editorType: 'sql', format: 1, queryType: 'table', rawSql: sql }],
      from: 'now-1d',
      to: 'now',
    }),
    signal: AbortSignal.timeout(120e3),
  });
  const a = (await res.json()).results?.A;
  if (!a || a.error) throw new Error(a?.error ?? `HTTP ${res.status}`);
  const f = a.frames?.[0];
  const names = f?.schema?.fields?.map((x) => x.name) ?? [];
  const vals = f?.data?.values ?? [];
  return (vals[0] ?? []).map((_, i) => Object.fromEntries(names.map((n, j) => [n, vals[j][i]])));
}

async function query(sql) {
  const r = await rows(sql);
  const v = r[0] && Object.values(r[0])[0];
  return v === undefined || v === null ? null : Number(v);
}

// Until opencomputer#1834 is live a credit refusal reads as OpenRouter's authentication_failed.
const CAUSE = `multiIf(event_name = 'turn.abandoned', 'abandoned',
  error_code = 'credits' OR (provider = 'openrouter' AND error_code = 'authentication_failed'), 'credit refusal',
  outcome = 'failed', if(error_code = '', 'failed, no code', error_code), '')`;
const TARGET = 0.001;
// Slack codes for a token that no longer works (opencomputer#1840): listed apart from threads that are gone.
const REVOKED = ['token_revoked', 'account_inactive', 'invalid_auth'];

/** Failures by cause over the day and the 7 days to `end`: count and distinct sessions; '*' is all rows. */
const ratesSql = (end, names, cause) => `SELECT if(grouping(c) = 1, '*', c) AS cause,
  countIf(day) AS n_day, uniqExactIf(session_key, day) AS s_day, count() AS n_week, uniqExact(session_key) AS s_week
FROM (SELECT ${cause} AS c, session_key, occurred_at > ${end} - INTERVAL 1 DAY AS day
  FROM ${EVENTS(names, `occurred_at > ${end} - INTERVAL 7 DAY AND occurred_at <= ${end} AND session_key != ''`)})
GROUP BY GROUPING SETS ((c), ()) ORDER BY n_week DESC`;

const pct = (a, b) => (b ? `${((100 * a) / b).toPrecision(2)}%` : 'n/a');
const flag = (a, b) => (b && a / b > TARGET ? ' (over 0.1%)' : '');

export async function rates(end) {
  const t = `toDateTime64('${fmt(end)}', 3)`;
  const paced = async (sql) => {
    const t0 = Date.now();
    try { return await rows(sql); } catch (e) { console.log(`BLIND failure rates: ${String(e).slice(0, 200)}`); return null; }
    finally { await sleep(Math.max(1000, 3 * (Date.now() - t0))); }
  };
  const table = (title, unit, r) => {
    if (!r) return;
    const all = r.find((x) => x.cause === '*');
    if (!all || !Number(all.n_week)) { console.log(`BLIND ${title}: no ${unit}s in 7 days`); return; }
    console.log(`${title}: ${all.n_day} ${unit}s / ${all.s_day} sessions in the day; ${all.n_week} / ${all.s_week} in 7 days`);
    for (const x of r.filter((x) => x.cause !== '*' && x.cause !== '')) {
      console.log(`  ${x.cause}: day ${x.n_day} ${unit}s ${pct(x.n_day, all.n_day)}${flag(x.n_day, all.n_day)}, ` +
        `${x.s_day} sessions ${pct(x.s_day, all.s_day)}; 7 days ${x.n_week} ${pct(x.n_week, all.n_week)}${flag(x.n_week, all.n_week)}, ` +
        `${x.s_week} sessions ${pct(x.s_week, all.s_week)}`);
    }
  };
  console.log('failure rates (per turn / request and per session; target 0.1%):');
  table('turns', 'turn', await paced(ratesSql(t, ['turn.ended', 'turn.abandoned'], CAUSE)));
  const orgs = await paced(`SELECT org_id, countIf(occurred_at > ${t} - INTERVAL 1 DAY) AS day, count() AS week, uniqExact(session_key) AS sessions
FROM ${EVENTS(['turn.ended'], `occurred_at > ${t} - INTERVAL 7 DAY AND occurred_at <= ${t}`)}
WHERE ${CAUSE} = 'credit refusal' GROUP BY org_id ORDER BY week DESC`);
  for (const o of orgs ?? []) console.log(`  credit refusals, org ${o.org_id}: day ${o.day}, 7 days ${o.week} in ${o.sessions} sessions`);
  table('computer API requests', 'request', await paced(ratesSql(t, ['httpapi.request'], "if(JSONExtractInt(data, 'status') = 503, '503 computer_unavailable', '')")));
  table('surface calls', 'call', await paced(ratesSql(t, ['surface.call'], "if(JSONExtractString(data, 'status') = 'error', if(error_code = '', 'error, no code', error_code), '')")));
  // surface-repeat reads only failed calls (no data is OK), so this is where surface.call going silent shows: Slack turns
  // were sent (turn_origins: from Slack, or to a session rendered in a Slack thread) and no surface call came back.
  // mirror.batch with surface 'slack' is not Slack activity: the mirror writes whatever the session does.
  const slack = await paced(`SELECT (SELECT uniqExact(dispatch_id) FROM turn_origins WHERE dispatched_at > ${t} - INTERVAL 1 DAY AND dispatched_at <= ${t}
    AND (via = 'slack' OR session_kind = 'thread')) AS turns,
  (SELECT count() FROM calvin_events WHERE occurred_at > ${t} - INTERVAL 1 DAY AND occurred_at <= ${t} AND event_name = 'surface.call' AND NOT synthetic) AS calls`);
  if (slack?.[0]) {
    const { turns, calls } = slack[0];
    console.log(`${Number(turns) > 0 && Number(calls) === 0 ? 'BLIND ' : 'ok    '}surface calls: ${calls} in the day for ${turns} Slack turns sent` +
      (Number(turns) > 0 && Number(calls) === 0 ? ' (surface.call is silent: k8-errors and surface-repeat cannot see Slack failures)' : ''));
  }
  // surface.gone (opencomputer#1840): a session's Slack thread refused writes that cannot heal (channel deleted or archived,
  // bot removed, token revoked), so the runner stopped writing to it. No alert: listed here, revoked tokens apart.
  const gone = await paced(`SELECT error_code AS code, count() AS n, arrayStringConcat(groupUniqArray(session_key), ' ') AS sessions,
  arrayStringConcat(groupUniqArray(org_id), ' ') AS orgs
FROM ${EVENTS(['surface.gone'], `occurred_at > ${t} - INTERVAL 1 DAY AND occurred_at <= ${t}`)} GROUP BY code ORDER BY n DESC`);
  if (gone) {
    const revoked = (g) => REVOKED.includes(g.code);
    console.log(`surface.gone in the day: ${gone.reduce((a, g) => a + Number(g.n), 0) || 'none'}`);
    for (const [title, list] of [['  threads gone', gone.filter((g) => !revoked(g))], ['  revoked tokens', gone.filter(revoked)]]) {
      for (const g of list) console.log(`${title}, ${g.code || 'no code'}: ${g.n}; sessions ${g.sessions || '-'}; orgs ${g.orgs || '-'}`);
    }
  }
}

const fmt = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

async function main() {
  if (!process.env.GRAFANA_TOKEN) throw new Error('GRAFANA_TOKEN is required');
  const groups = JSON.parse(readFileSync(new URL('./alerting/rules.json', import.meta.url))).groups;
  const rules = new Map(groups.flatMap((g) => g.rules).map((r) => [r.uid, r]));
  const end = new Date(Math.floor(Date.now() / 3600e3) * 3600e3);
  console.log(`daily look: ${HOURS} h to ${fmt(end)} UTC`);
  for (const uid of DAILY) {
    const r = rules.get(uid);
    if (!r) { console.log(`BLIND ${uid}: not defined in rules.json`); continue; }
    const window = r.data[0].relativeTimeRange.from;
    const widen = WIDEN[uid]?.to;
    const step = Math.max(3600, widen ?? window);
    const ev = r.data.find((d) => d.refId === r.condition).model.conditions[0].evaluator;
    const scale = WIDEN[uid]?.count ? widen / window : 1;
    const limit = ev.params[0] * scale;
    const over = (v) => v !== null && (ev.type === 'gt' ? v > limit : v < limit);
    let n = 0, empty = 0, bad = 0, worst = null, worstAt = null, last = null, errors = 0;
    // Always the point at `end`, even when the check's window is longer than --hours.
    for (let at = end.getTime() - Math.max(0, Math.floor((HOURS * 3600) / step) - 1) * step * 1000; at <= end.getTime(); at += step * 1000) {
      const t0 = Date.now();
      try {
        const v = await query(asOf(r.data[0].model.rawSql, fmt(new Date(at)), widen));
        n++;
        if (v === null) empty++;
        last = v;
        if (over(v)) bad++;
        if (v !== null && (worst === null || (ev.type === 'gt' ? v > worst : v < worst))) [worst, worstAt] = [v, at];
      } catch (e) {
        errors++;
        console.error(`${uid} at ${fmt(new Date(at))}: ${String(e).slice(0, 200)}`);
        if (String(e).includes('429')) await sleep(60e3);
      }
      await sleep(Math.max(1000, 3 * (Date.now() - t0)));
    }
    const show = (v) => (v === null ? 'no data' : Number(v.toPrecision(4)));
    console.log(
      `${bad ? 'OVER  ' : errors || empty || !n ? 'BLIND ' : 'ok    '}${uid} (${r.title}${widen ? `, window widened to ${widen} s` : ''}): ` +
        `${bad}/${n} points ${ev.type === 'gt' ? '>' : '<'} ${limit}; worst ${show(worst)}${worstAt ? ` at ${fmt(new Date(worstAt))}` : ''}; latest ${show(last)}` +
        (empty ? `; no data at ${empty} points (too few rows, or the source is silent)` : '') +
        (errors ? `; ${errors} queries failed` : ''),
    );
  }
  await rates(end);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
