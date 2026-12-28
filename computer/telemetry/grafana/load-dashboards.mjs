#!/usr/bin/env node
// Loads the rendered dashboards (dashboards/*.json) into Grafana, folder Calvin.
//
//   GRAFANA_TOKEN=… node telemetry/grafana/load-dashboards.mjs [--dry-run] [--take-over] [uid …]
//
// Without uids: every rendered dashboard that is already in Grafana (a new one must be named).
// Each load is saved with the message `LOADED <commit>`. A dashboard whose latest version has another message was
// changed in Grafana since: the load refuses it, so a change made there is never silently lost. Carry the change
// into dashboards.mjs or render.mjs first, then load with --take-over. The previous version number is printed as the
// way back (Dashboard settings → Versions → Restore). A dashboard Grafana already holds as rendered is left as it is
// (Grafana saves no version for an unchanged dashboard, so its latest message can stay older than this loader).

import { isDeepStrictEqual } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const GRAFANA = process.env.GRAFANA_URL ?? 'https://opencomputer.grafana.net';
const FOLDER_UID = 'calvin';
const DATASOURCE = { text: 'Calvin Tinybird', value: 'calvin-tinybird' };
const LOADED = 'Loaded from opencomputer computer/telemetry/grafana at';
const HERE = import.meta.dirname;
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const TAKE_OVER = args.includes('--take-over');
const named = args.filter((a) => !a.startsWith('--'));

async function api(method, p, body) {
  const res = await fetch(`${GRAFANA}${p}`, {
    method,
    headers: { authorization: `Bearer ${process.env.GRAFANA_TOKEN}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 404) return null;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

const commit = execFileSync('git', ['rev-parse', '--short=9', 'HEAD'], { cwd: HERE }).toString().trim();
const dirty = execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: HERE }).toString().trim();
if (dirty && !DRY) throw new Error(`uncommitted changes under ${HERE}: load from a commit, so the message names what was loaded`);

const rendered = readdirSync(path.join(HERE, 'dashboards'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(path.join(HERE, 'dashboards', f), 'utf8')));
for (const uid of named) if (!rendered.some((d) => d.uid === uid)) throw new Error(`no rendered dashboard ${uid}`);

let refused = 0;
for (const d of rendered) {
  const live = await api('GET', `/api/dashboards/uid/${d.uid}`);
  if (named.length ? !named.includes(d.uid) : !live) {
    if (!live && !named.length) console.log(`${d.uid}: not in Grafana, skipped (name it to create it)`);
    continue;
  }
  const version = live?.dashboard.version;
  const dashboard = { ...d, id: live?.dashboard.id ?? null, version };
  for (const v of dashboard.templating?.list ?? []) if (v.name === 'datasource') v.current = DATASOURCE;
  if (live && Object.entries(dashboard).every(([k, v]) => isDeepStrictEqual(live.dashboard[k], v))) {
    console.log(`${d.uid}: version ${version} already as rendered, nothing to load`);
    continue;
  }
  if (live) {
    const versions = await api('GET', `/api/dashboards/uid/${d.uid}/versions?limit=1`);
    const last = (versions.versions ?? versions)[0];
    if (!last?.message?.startsWith(LOADED) && !TAKE_OVER) {
      console.log(`${d.uid}: REFUSED, version ${version} was saved in Grafana (${last?.created}, "${last?.message ?? ''}"), not by this loader`);
      refused++;
      continue;
    }
  }
  if (DRY) {
    console.log(`${d.uid}: would load over version ${version ?? '(new)'}`);
    continue;
  }
  const res = await api('POST', '/api/dashboards/db', { dashboard, folderUid: FOLDER_UID, overwrite: false, message: `${LOADED} ${commit}` });
  console.log(`${d.uid}: version ${res.version} loaded (${commit}); way back: version ${version ?? 'none'}`);
}
if (refused) {
  console.error(`${refused} refused: carry the Grafana change into the repository, then load again with --take-over`);
  process.exit(1);
}
