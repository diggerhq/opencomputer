import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fence } from '../offload-protocol.js';
import type { Aws } from './aws.js';
import { type Jobs, offloadJobs } from './jobs.js';
import { type Ledger, openLedger } from './ledger.js';

// A fake builder agent (the contract's HTTP API) and a fake AWS: no call leaves this process.
interface FakeJob { body: Record<string, unknown>; state: string; exitCode?: number; log: Buffer; cancelled?: boolean }
const agentJobs = new Map<string, FakeJob>();
let badAuth = 0;
const server = http.createServer((req, res) => {
  if (req.headers['x-aws-proxy-auth'] !== 'tok') return badAuth++, res.writeHead(401).end();
  const u = new URL(req.url!, 'http://x');
  const m = u.pathname.match(/^\/jobs\/([^/]+)(\/log|\/cancel|\/urls)?$/);
  let body = '';
  req.on('data', (d) => (body += d)).on('end', () => {
    if (u.pathname === '/') return res.end(JSON.stringify({ ok: true }));
    if (req.method === 'POST' && u.pathname === '/jobs') {
      const b = JSON.parse(body);
      agentJobs.set(b.id, { body: b, state: 'running', log: Buffer.alloc(0) });
      return res.writeHead(202).end('{}');
    }
    const j = m && agentJobs.get(m[1]);
    if (!j) return res.writeHead(404).end();
    if (m[2] === '/log') {
      const off = Number(u.searchParams.get('offset'));
      return res.writeHead(200, { 'X-Log-Offset': String(j.log.length) }).end(j.log.subarray(off));
    }
    if (m[2] === '/cancel') return (j.cancelled = true), (j.state = 'cancelled'), res.end('{}');
    if (m[2] === '/urls') return res.end('{}');
    res.end(JSON.stringify({ id: m[1], state: j.state, exitCode: j.exitCode, ...(j.state === 'done' && { artifactSha256: 'ab'.repeat(32), artifactBytes: 10 }) }));
  });
});
let endpoint = '';
beforeAll(() => new Promise<void>((r) => server.listen(0, '127.0.0.1', () => ((endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`), r()))));
afterAll(() => void server.close());

function fakeAws() {
  const runs: Record<string, unknown>[] = [];
  const terminated: string[] = [];
  let n = 0;
  const a: Aws = {
    run: async (s) => (runs.push({ ...s }), { microvmId: `mv-${++n}`, endpoint }),
    state: async (id) => (terminated.includes(id) ? 'TERMINATED' : 'RUNNING'),
    authToken: async () => 'tok',
    terminate: async (id) => void terminated.push(id),
    list: async () => [],
    presignPut: async (k) => `https://s3.test/put/${k}`,
    presignGet: async (k) => `https://s3.test/get/${k}`,
  };
  return { a, runs, terminated };
}

const F = (o: Partial<Fence> = {}): Fence => ({ org: 'o', sessionKey: 'C1:1.1', runnerId: 'r1', epoch: 10, ...o });
const config = { images: { s: 'img-s' }, maxConcurrent: 1, queueMax: 2, maxMinutes: 60, sourceMaxMb: 10, artifactMaxMb: 10 };

function setup(o: { now?: () => number } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  const ledger: Ledger = openLedger(dir);
  const aws = fakeAws();
  const jobs: Jobs = offloadJobs({ config, aws: aws.a, ledger, logsDir: path.join(dir, 'logs'), hostTag: 'i-host', pollMs: 10, bootMs: 2000, now: o.now });
  const go = async (f = F(), cmd = 'make') => {
    const { id } = await jobs.submit(f, { size: 's', cmd, sourceBytes: 1, timeoutMin: 5 });
    jobs.start(f, id);
    return id;
  };
  return { jobs, ledger, aws, go };
}

describe('offload jobs', () => {
  it('fences: another session, runner or older epoch is refused; a newer epoch takes over', async () => {
    const { jobs } = setup();
    const { id } = await jobs.submit(F(), { size: 's', cmd: 'x', sourceBytes: 1 });
    expect(() => jobs.status(F({ sessionKey: 'C2:2.2' }), id)).toThrow(expect.objectContaining({ code: 'not-found' }));
    expect(() => jobs.status(F({ org: 'other' }), id)).toThrow(expect.objectContaining({ code: 'not-found' }));
    expect(() => jobs.cancel(F({ runnerId: 'r2' }), id)).toThrow(expect.objectContaining({ code: 'not-found' }));
    expect(() => jobs.status(F({ epoch: 9 }), id)).toThrow(expect.objectContaining({ code: 'stale-fence' }));
    expect(jobs.list(F({ sessionKey: 'C2:2.2' }))).toEqual([]);
    expect(() => jobs.status(undefined, id)).toThrow(expect.objectContaining({ code: 'refused' }));
    jobs.list(F({ runnerId: 'r2', epoch: 11 }));
    expect(() => jobs.status(F(), id)).toThrow(expect.objectContaining({ code: 'stale-fence' }));
    expect(jobs.list(F({ runnerId: 'r2', epoch: 11 }))[0]).toMatchObject({ id, state: 'cancelled' });
  });
});
