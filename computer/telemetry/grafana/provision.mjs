#!/usr/bin/env node
// Loads the live Calvin alert rules and their delivery into Grafana (work 216,
// track 2). Idempotent: run it again after changing LIVE or the rules.
//
//   GRAFANA_TOKEN=… ALERT_EMAIL=… [SRE_BOT_API_KEY=…] node telemetry/grafana/provision.mjs [--dry-run]
//
// Where alerts go, with SRE_BOT_API_KEY (a key made for this, sent by Grafana as `x-api-key`):
// - every rule → the SRE bot, through the Computer API's `POST /bots/{bot}/tell`;
// - rules labelled `email: "true"` (the product may be down, and the bot runs on it) → also email to ALERT_EMAIL;
// - rules labelled `route: "person"` (delivery.mjs: the bot is not being reached) → email only.
// Without it: no webhook (an existing `sre-bot` contact point is removed, key and all), every rule → email,
// and `calvin-delivery-bot-failed` is paused, since there is no route to the bot to fail. Rules labelled
// `route: "shadow"` (on trial) reach nobody, with the key or without. `route: "bot"` (only the bot can act on them) are never emailed: without the key they show in Grafana only. Grafana stores the
// key in plaintext, readable by its admins: never use a personal or broad key.

import { readFileSync } from 'node:fs';

const GRAFANA = process.env.GRAFANA_URL ?? 'https://opencomputer.grafana.net';
const BOT = process.env.SRE_BOT_ID ?? 'cs_58kq08e1j8c1amtj';
const TELL = `https://app.opencomputer.dev/api/managed-agents/computer/bots/${BOT}/tell`;
const FOLDER_UID = 'calvin';
const DRY = process.argv.includes('--dry-run');
const MUTED = 'calvin-always-muted';

// Rules that are on. The dry run (2026-12-28, two weeks of production data) found these quiet on normal operation.
// Waiting, with what they wait for:
// - k2/k3 warm, new, resume: runner `path` and `surface` (opencomputer#1744); limits to be reset from fresh numbers, and
//   their queries read `turns` (hourly group only).
// - k6-all: steers have values again (#1804), but people send 1 to 3 a day, too few for a latency rule.
// - deploy-regression runner and gateway: `path` (#1744). dark-dispatch: #1696's version of the query.
// - canary-missing and canary-failing: the canary is not built.
// - api-slack-k2-v4-ratio and api-slack-k3-v4-ratio: never (every turn is protocol 4; they cannot fire).
const names = (list) => new Set(list.trim().split(/\s+/).map((n) => `calvin-${n}`));

export const LIVE = names(`
  k7-failures k7-lost k8-errors k8-rate-limited
  no-host gateway-down pipeline-silent telemetry-gaps person-wait
  surface-repeat api-503-spike api-503-repeat slack-lost
  api-recover-alarms-1h api-api-503-ratio api-held-write-timeouts-15m api-freshness-p95
  delivery-bot-failed delivery-rules-failing outside-telemetry-healthz
`);

// Checks moved to the daily look (review of 2026-12-28, work 216) are listed in daily-look.mjs.

// What a firing rule asks of the bot: `now`, production is broken for someone; `later`, a trend to read in the day.
const LATER = names(`
  k1-all k5-all deploy-regression-runner deploy-regression-gateway
  telemetry-drops telemetry-gaps api-freshness-p95 api-wire-refused-5m
  coverage-blank-fields coverage-dispatch-join
`);

const TEMPLATE = `{{ define "sre-bot.text" -}}
Grafana alert for the SRE bot ({{ .Status }}, {{ len .Alerts.Firing }} firing, {{ len .Alerts.Resolved }} resolved). Stack ${GRAFANA}, folder Calvin. Rules and queries: opencomputer computer/telemetry/grafana/rules.mjs.
{{ range .Alerts }}
- [{{ .Status }}] {{ .Labels.alertname }} (rule {{ .Labels.rule }}, {{ .Labels.urgency }}{{ if eq .Labels.email "true" }}, also emailed to a person{{ end }})
  since {{ .StartsAt.UTC.Format "2006-01-02 15:04:05" }} UTC{{ if eq .Status "resolved" }}, resolved {{ .EndsAt.UTC.Format "2006-01-02 15:04:05" }} UTC{{ end }}
  values: {{ range $k, $v := .Values }}{{ $k }}={{ $v }} {{ end }}
  {{ with .Annotations.summary }}summary: {{ . }}{{ end }}
  {{ with .Annotations.description }}{{ . }}{{ end }}
  {{ with .GeneratorURL }}rule: {{ . }}{{ end }}
{{ end }}
{{- end }}
{{ define "sre-bot.payload" -}}
{{ coll.Dict "text" (tmpl.Exec "sre-bot.text" .) | data.ToJSON }}
{{- end }}`;

async function upsert(base, name, body) {
  const all = (await api('GET', base)) ?? [];
  await api(all.some((t) => t.name === name) ? 'PUT' : 'POST', all.some((t) => t.name === name) ? `${base}/${name}` : base, body);
}

async function api(method, path, body) {
  if (DRY && method !== 'GET') {
    console.log(`would ${method} ${path}`);
    return null;
  }
  const res = await fetch(`${GRAFANA}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${process.env.GRAFANA_TOKEN}`,
      'content-type': 'application/json',
      // Provisioned through the API but still editable in the UI, so a person can silence or pause a rule in an incident.
      'x-disable-provenance': 'true',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

/** Where the policy tree sends an alert with these labels: matching routes in order, past one only with `continue`; a muted route sends nothing. */
export function deliveries(tree, labels) {
  const out = [];
  for (const route of tree.routes ?? []) {
    if (!route.object_matchers.every(([k, op, v]) => op === '=' && labels[k] === v)) continue;
    if (!route.mute_time_intervals?.length) out.push(route.receiver);
    if (!route.continue) return out;
  }
  return [tree.receiver];
}

// Grafana refuses `__dashboardUid__` without `__panelId__`; the rules name a dashboard, not a panel, so it becomes a link.
function annotations({ annotations: { __dashboardUid__: dash, ...rest } }) {
  return dash ? { ...rest, dashboard: `${GRAFANA}/d/${dash}` } : rest;
}

async function contactPoint(existing, cp) {
  const found = existing.find((e) => e.name === cp.name);
  if (found) await api('PUT', `/api/v1/provisioning/contact-points/${found.uid}`, { ...cp, uid: found.uid });
  else await api('POST', '/api/v1/provisioning/contact-points', cp);
  console.log(`contact point ${cp.name}: ${found ? 'updated' : 'created'}`);
}

async function main() {
  if (!process.env.GRAFANA_TOKEN) throw new Error('GRAFANA_TOKEN is required');
  const email = process.env.ALERT_EMAIL;
  if (!email) throw new Error('ALERT_EMAIL is required: the person outages reach when the product (and the bot) are down');

  const doc = JSON.parse(readFileSync(new URL('./alerting/rules.json', import.meta.url), 'utf8'));
  const known = new Set(doc.groups.flatMap((g) => g.rules.map((r) => r.uid)));
  const unknown = [...LIVE].filter((uid) => !known.has(uid));
  if (unknown.length) throw new Error(`LIVE names rules not in rules.json: ${unknown.join(', ')}`);

  await api('PUT', '/api/v1/provisioning/templates/sre-bot', { template: TEMPLATE });

  const existing = (await api('GET', '/api/v1/provisioning/contact-points')) ?? [];
  const key = process.env.SRE_BOT_API_KEY;
  if (key)
    await contactPoint(existing, {
      name: 'sre-bot',
      type: 'webhook',
      disableResolveMessage: false,
      settings: { url: TELL, httpMethod: 'POST', headers: { 'x-api-key': key }, payload: { template: '{{ template "sre-bot.payload" . }}' } },
    });
  await contactPoint(existing, { name: 'person-email', type: 'email', disableResolveMessage: false, settings: { addresses: email, singleEmail: true } });

  // Always muted (an interval with no limits matches every moment): `route: bot` rules while there is no bot route.
  await upsert('/api/v1/provisioning/mute-timings', MUTED, { name: MUTED, time_intervals: [{}] });
  // First, so no later route matches it: a `route: shadow` rule (on trial) is muted always and sent nowhere.
  const SHADOW = { receiver: key ? 'sre-bot' : 'person-email', object_matchers: [['route', '=', 'shadow']], mute_time_intervals: [MUTED] };
  const policy = { group_by: ['grafana_folder', 'alertname'], group_wait: '30s', group_interval: '5m', repeat_interval: '4h' };
  const tree = key
      ? {
          ...policy,
          receiver: 'sre-bot',
          routes: [
            SHADOW,
            { receiver: 'person-email', object_matchers: [['route', '=', 'person']] },
            // A stuck session's rule stays firing for hours: told when it starts and ends, not every 4 h.
            { receiver: 'sre-bot', object_matchers: [['notify', '=', 'once']], repeat_interval: '168h' },
            { receiver: 'sre-bot', object_matchers: [['email', '=', 'true']], continue: true },
            { receiver: 'person-email', object_matchers: [['email', '=', 'true']] },
          ],
        }
      : {
          ...policy,
          receiver: 'person-email',
          routes: [SHADOW, { receiver: 'person-email', object_matchers: [['route', '=', 'bot']], mute_time_intervals: [MUTED] }],
        };
  await api('PUT', '/api/v1/provisioning/policies', tree);
  console.log(`notification policy: ${key ? 'bot, and email for email/person rules' : 'email only (no SRE_BOT_API_KEY)'}`);
  if (!key)
    for (const cp of existing.filter((e) => e.name === 'sre-bot')) {
      await api('DELETE', `/api/v1/provisioning/contact-points/${cp.uid}`);
      console.log('contact point sre-bot: removed');
    }

  const seconds = (d) => ({ '1m': 60, '5m': 300, '1h': 3600 })[d] ?? Number.parseInt(d, 10);
  for (const g of doc.groups) {
    const rules = g.rules.filter((r) => LIVE.has(r.uid)).map((r) => ({ ...r, annotations: annotations(r), labels: { ...r.labels, rule: r.uid, urgency: LATER.has(r.uid) ? 'later' : 'now' }, isPaused: !key && r.uid === 'calvin-delivery-bot-failed', folderUID: FOLDER_UID, ruleGroup: g.name, orgID: 1 }));
    if (!rules.length) continue;
    if (DRY) for (const r of rules) console.log(`  ${r.uid} → ${deliveries(tree, r.labels).join(' + ') || 'nobody'}`);
    await api('PUT', `/api/v1/provisioning/folder/${FOLDER_UID}/rule-groups/${g.name}`, { title: g.name, interval: seconds(g.interval), rules });
    console.log(`group ${g.name}: ${rules.map((r) => r.uid.replace(/^calvin-/, '')).join(', ')}`);
  }
  // A group PUT drops the rules no longer in it, but a group left with no live rule is not PUT: delete what is loaded
  // in this folder and not live (ours only: `calvin-` uids; a rule added by hand stays), so taking a rule out of LIVE (or out of rules.json) unloads it.
  const loaded = (await api('GET', '/api/v1/provisioning/alert-rules')) ?? [];
  for (const r of loaded.filter((r) => r.folderUID === FOLDER_UID && r.uid.startsWith('calvin-') && !LIVE.has(r.uid))) {
    await api('DELETE', `/api/v1/provisioning/alert-rules/${r.uid}`);
    console.log(`rule ${r.uid}: removed`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
