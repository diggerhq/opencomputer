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
import { readFileSync } from 'node:fs';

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

async function query(sql) {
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
  const v = a.frames?.[0]?.data?.values?.[0]?.[0];
  return v === undefined || v === null ? null : Number(v);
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
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1); });
