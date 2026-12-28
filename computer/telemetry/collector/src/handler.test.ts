import { beforeAll, describe, expect, it } from 'vitest';
import { tbTime, uuidv7 } from '../../../src/telemetry/envelope.js';
import { digest, digestKey } from './batch.js';
import { generateKeys, sign } from './credential.js';
import { type Env, handle } from './handler.js';

const NOW = Date.UTC(2030, 0, 1);
let keys: Awaited<ReturnType<typeof generateKeys>>;
let token: string;
let env: Env;

beforeAll(async () => {
  keys = await generateKeys();
  token = await sign({ org_id: 'org_1', host_id: 'host-a', exp: NOW / 1000 + 3600 }, keys.privateKey);
  env = {
    TINYBIRD_API_URL: 'https://tb.example/',
    TINYBIRD_APPEND_TOKEN: 'p.append',
    REPO_DIGEST_KEY: 'digest-secret',
    CREDENTIAL_PUBLIC_KEY: keys.publicKey,
    VERSION: 'abc1234',
  };
});

const event = (over: Record<string, unknown> = {}) => ({
  schema_version: 1,
  event_id: uuidv7(NOW),
  event_name: 'fork.repo',
  occurred_at: tbTime(NOW),
  service_name: 'host',
  service_version: '1.0.0',
  region: 'westus2',
  synthetic: false,
  trace_id: uuidv7(NOW),
  session_key: 'T1:C1:1.2',
  duration_ms: 120,
  data: { repo: 'opencomputer', fetch_ms: 100 },
  ...over,
});
const turn = (over: Record<string, unknown> = {}) => ({
  schema_version: 1,
  turn_id: uuidv7(NOW),
  trace_id: uuidv7(NOW),
  session_key: 'T1:C1:1.2',
  sent_at: tbTime(NOW - 5000),
  region: 'westus2',
  gateway_version: 'g',
  host_version: 'h',
  runner_version: 'r',
  synthetic: false,
  outcome: 'completed',
  first_visible_ms: 2100,
  ...over,
});

interface Posted {
  url: string;
  auth: string | null;
  rows: Record<string, unknown>[];
}

/** A fake Tinybird: records each POST, answers `status`. */
function tinybird(status = 202) {
  const posted: Posted[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const rows = String(init.body)
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    posted.push({ url, auth: new Headers(init.headers).get('Authorization'), rows });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  const rows = (ds: string) => posted.filter((p) => p.url.includes(`name=${ds}`)).flatMap((p) => p.rows);
  return { f, posted, rows };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://telemetry.example/v1/events', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const batch = (events: unknown[] = [event()], turns: unknown[] = [turn()]) => ({ host_boot_id: 'boot-1', batch_seq: 7, events, turns });

describe('collector', () => {
  it('never accepts what it cannot forward: a missing secret is 503 on every batch and on /healthz, never a 2xx hosts would delete', async () => {
    for (const k of ['TINYBIRD_APPEND_TOKEN', 'TINYBIRD_API_URL', 'REPO_DIGEST_KEY', 'CREDENTIAL_PUBLIC_KEY'] as const) {
      const off = { ...env, [k]: undefined };
      const post = await handle(new Request('https://c.example/v1/events', { method: 'POST', body: '{}' }), off);
      expect(post.status).toBe(503);
      const health = await handle(new Request('https://c.example/healthz'), off);
      expect(health.status).toBe(503);
      expect(await health.json()).toEqual({ ok: false, missing: [k], version: null });
    }
    expect((await handle(new Request('https://c.example/healthz'), env)).status).toBe(200);
  });

  it('names the running version on /healthz, so a deploy can wait for its own version to answer', async () => {
    const health = await handle(new Request('https://c.example/healthz'), { ...env, CF_VERSION_METADATA: { id: 'v-123' } });
    expect(await health.json()).toEqual({ ok: true, version: 'v-123' });
  });

  it('overwrites a forged org_id and host_id from the credential', async () => {
    const tb = tinybird();
    await handle(post(batch([event({ org_id: 'org_victim', host_id: 'host-z' })], [turn({ org_id: 'org_victim' })])), env, tb.f, NOW);
    for (const r of [...tb.rows('calvin_events'), ...tb.rows('calvin_turns')]) {
      expect(r.org_id).toBe('org_1');
      expect(r.host_id).toBe('host-a');
    }
  });

  it('replaces repository names with the keyed digest', async () => {
    const tb = tinybird();
    await handle(post(batch([event(), event({ event_name: 'housekeeping.fetch', data: { repo: 'opencomputer' } })], [])), env, tb.f, NOW);
    const want = await digest(await digestKey('digest-secret'), 'opencomputer');
    expect(want).toMatch(/^[0-9a-f]{12}$/);
    const repos = tb.rows('calvin_events').map((r) => JSON.parse(r.data as string).repo).filter(Boolean);
    expect(repos).toEqual([want, want]);
    expect(JSON.stringify(tb.posted)).not.toContain('opencomputer');
  });
});
