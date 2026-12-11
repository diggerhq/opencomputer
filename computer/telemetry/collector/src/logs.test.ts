import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeys, sign } from './credential.js';
import { type Env, handle } from './handler.js';
import { MAX_RECORDS, MAX_STRING, parseRecords, redact } from './logs.js';

const NOW = Date.UTC(2030, 0, 1);
let keys: Awaited<ReturnType<typeof generateKeys>>;
let token: string;
let env: Env;

beforeAll(async () => {
  keys = await generateKeys();
  token = await sign({ org_id: 'org_1', host_id: 'host-a', exp: NOW / 1000 + 3600 }, keys.privateKey);
  env = {
    CREDENTIAL_PUBLIC_KEY: keys.publicKey,
    AXIOM_INGEST_TOKEN: 'xaat-ingest',
    AXIOM_URL: 'https://axiom.example/',
    AXIOM_LOGS_DATASET: 'oc-platform-logs-prod',
    VERSION: 'abc1234',
  };
});

/** A fake Axiom: records each POST, answers `status`. */
function axiom(status = 200) {
  const posted: { url: string; auth: string | null; rows: Record<string, unknown>[] }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const rows = String(init.body)
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    posted.push({ url, auth: new Headers(init.headers).get('Authorization'), rows });
    return new Response('{}', { status });
  }) as unknown as typeof fetch;
  const rows = (ds: string) => posted.filter((p) => p.url.includes(`/datasets/${ds}/`)).flatMap((p) => p.rows);
  return { f, posted, rows };
}

const ndjson = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n');
const post = (body: string, headers: Record<string, string> = {}) =>
  new Request('https://telemetry.example/v1/logs', { method: 'POST', headers: { Authorization: `Bearer ${token}`, ...headers }, body });
const line = (over: Record<string, unknown> = {}) => ({ timestamp: '2030-01-01T00:00:00Z', unit: 'slack-presence-host.service', message: 'started', ...over });

describe('/v1/logs', () => {
  it('sends logs to the dataset with the collector token, identity from the credential', async () => {
    const ax = axiom();
    const res = await handle(post(ndjson([line({ host_id: 'host-z', org_id: 'org_victim' })])), env, ax.f, NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ logs: 1, invalid: 0 });
    expect(ax.posted.map((p) => [p.url, p.auth])).toEqual([
      ['https://axiom.example/v1/datasets/oc-platform-logs-prod/ingest?timestamp-field=timestamp', 'Bearer xaat-ingest'],
    ]);
    const [log] = ax.rows('oc-platform-logs-prod');
    expect(log).toMatchObject({ org_id: 'org_1', host_id: 'host-a', collector_version: 'abc1234', message: 'started' });
  });

  it('redacts secrets before Axiom and never forwards the credential', async () => {
    const ax = axiom();
    const msg = `podman run -e ANTHROPIC_API_KEY=sk-ant-abcdefghijklmnopqrstu -e GH_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz Authorization: Bearer ${token}`;
    await handle(post(ndjson([line({ message: msg })])), env, ax.f, NOW);
    const out = JSON.stringify(ax.posted);
    expect(out).not.toContain('sk-ant-abc');
    expect(out).not.toContain('ghp_abc');
    expect(out).not.toContain(token.split('.')[1]);
    expect(ax.rows('oc-platform-logs-prod')[0].message).toContain('podman run -e ANTHROPIC_API_KEY=[redacted]');
  });

  it('drops and counts what is not an object, forwarding the rest', async () => {
    const ax = axiom();
    const res = await handle(post(`${ndjson([line(), 'x', [1]])}\n{broken`), env, ax.f, NOW);
    expect(await res.json()).toEqual({ logs: 1, invalid: 3 });
  });

  it('answers 503 when Axiom fails, so Vector keeps the batch', async () => {
    for (const status of [500, 429, 403]) expect((await handle(post(ndjson([line()])), env, axiom(status).f, NOW)).status).toBe(503);
  });

  it('rejects a missing credential with 401 and sends nothing', async () => {
    const ax = axiom();
    const req = new Request('https://telemetry.example/v1/logs', { method: 'POST', body: ndjson([line()]) });
    expect((await handle(req, env, ax.f, NOW)).status).toBe(401);
    expect(ax.posted).toHaveLength(0);
  });

  it('rate-limits logs on their own key', async () => {
    const keysSeen: string[] = [];
    const limited = { ...env, RATE_LIMITER: { limit: async ({ key }: { key: string }) => (keysSeen.push(key), { success: false }) } };
    expect((await handle(post(ndjson([line()])), limited, axiom().f, NOW)).status).toBe(429);
    expect(keysSeen).toEqual(['logs:host-a']);
  });

  it('accepts and discards when logs are off (no Axiom token), and 503s when half configured', async () => {
    const ax = axiom();
    expect((await handle(post(ndjson([line()])), { ...env, AXIOM_INGEST_TOKEN: undefined }, ax.f, NOW)).status).toBe(202);
    expect(ax.posted).toHaveLength(0);
    expect((await handle(post(ndjson([line()])), { ...env, AXIOM_LOGS_DATASET: undefined }, ax.f, NOW)).status).toBe(503);
  });
});

describe('parseRecords', () => {
  it('reads NDJSON and JSON arrays, and refuses too many records', () => {
    expect(parseRecords('{"a":1}\n\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseRecords('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(parseRecords('[')).toBe('not JSON');
    expect(parseRecords(Array(MAX_RECORDS + 1).fill('{}').join('\n'))).toBe('too many records');
  });
});

describe('redact', () => {
  it.each([
    ['token=abc123def', 'token=[redacted]'],
    ['"client_secret":"s3cr3t-value"', '"client_secret":"[redacted]"'],
    ['https://user:hunter2@example.com/x', 'https://user:[redacted]@example.com/x'],
    ['xoxb-1234-5678-abcdefgh', '[redacted]'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_part-x', '[redacted]'],
    ['AKIAABCDEFGHIJKLMNOP', '[redacted]'],
    ['podman rm -f sp-1234: no such container', 'podman rm -f sp-1234: no such container'],
  ])('%s', (input, want) => expect(redact(input)).toBe(want));

  it('truncates long strings', () => {
    expect(redact('x'.repeat(MAX_STRING + 10)).length).toBeLessThan(MAX_STRING + 20);
  });
});
