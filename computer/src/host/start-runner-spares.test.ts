// Step 10 of work 103: how a new thread on a `podman` host takes a spare
// container, and what happens when it cannot (start-runner.ts).
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lines, send } from '../ipc.js';
import type { HostToRunner, RunnerToHost, SessionSpec } from '../protocol.js';
import { createTelemetry } from '../telemetry/emitter.js';
import type { TelemetryEvent } from '../telemetry/envelope.js';
import type { Bound, SandboxSpares } from './sandbox/spares.js';
import type { SandboxStarts, Started } from './sandbox/start.js';
import { storageNames } from '../workspaces/clones.js';
import { type Runner, type StartDeps, runnerStarts } from './start-runner.js';

vi.mock('../workspaces/index.js', async (orig) => ({ ...(await orig<typeof import('../workspaces/index.js')>()), workspacesEnabled: () => true, workspacePrepared: () => true }));

const owner = { id: 'usr_pat', dir: 'pat', gitName: 'Pat', gitEmail: 'pat@example.com' };
const S = 'cs_0000000000000001';
const thread = (key: string, sessionId: string): SessionSpec => ({
  sessionId, storage: storageNames({ key }), owner, title: 't', mode: 'default', sdkSessionId: 'old',
  origin: { type: 'slack', slack: { teamId: 'T1', channelId: 'C1', channelName: null, threadTs: '1.1', url: null } },
  delivery: { generation: 1, mode: 'slack', team: 'T1', channel: 'C1', threadTs: '1.1', buttonAddress: key },
});
const spec = thread('C1:1.1', S);
const ID = 'aaaaaaaaaaaaaaaa';
const record = { id: ID, person: 'pat', key: 'C1:1.1', sessionId: S, createdAt: '', usedAt: '', repos: {} };
const creds = { slack: { botToken: 'x', botUserId: 'U' } };
const open: (net.Socket | net.Server)[] = [];
afterEach(() => {
  for (const s of open.splice(0)) 'destroy' in s ? s.destroy() : s.close();
});

/** A connected pair: the host's end, and what the runner's end was sent; `answer` is the runner's reply to a call. */
async function pair(answer: (m: HostToRunner & { id?: string }) => RunnerToHost | RunnerToHost[] | undefined) {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'sp-')), 'r.sock');
  const got: HostToRunner[] = [];
  let runner!: net.Socket;
  const server = net.createServer((s) => {
    open.push((runner = s));
    lines(s, (m: HostToRunner) => {
      got.push(m);
      for (const a of [answer(m) ?? []].flat()) send(s, a);
      if (m.t === 'exit') s.end();
    });
  });
  await new Promise<void>((r) => server.listen(file, r));
  const sock = net.createConnection(file);
  await new Promise((r) => sock.once('connect', r));
  open.push(sock, server);
  await vi.waitFor(() => expect(runner).toBeDefined());
  return { sock, got, say: (m: RunnerToHost) => send(runner, m) };
}

async function rig(o: { known?: boolean; bind?: () => Promise<Bound>; answer?: Parameters<typeof pair>[0]; noSpares?: boolean; unbound?: boolean; creds?: object } = {}) {
  const log: string[] = [];
  /** What the model proxy was asked for a claim, and after which step. */
  const proxy: string[] = [];
  const sent: TelemetryEvent[] = [];
  const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: (b) => void sent.push(...b.events) });
  const spare = await pair(o.answer ?? ((m) => (m.t === 'claim' ? { t: 'reply', id: m.id!, ok: true } : undefined)));
  const cold = await pair(() => undefined);
  const pool = new Set<Runner>();
  const spares = {
    launch: async () => ({ id: ID, run: `/run/sp/sandbox/${ID}`, sock: spare.sock, createMs: 1, startMs: 2 }),
    known: () => !!o.known,
    bind: async (id, s) => {
      log.push(`bind ${id} ${s.sessionId}`);
      if (o.bind) return o.bind();
      const { sdkSessionId: _s, ...session } = s;
      return { record, run: `/run/sp/sandbox/${ID}`, session, api: undefined, readyMs: 2, mountMs: 3, addMs: 4 };
    },
    discard: async (id) => void log.push(`removed ${id}`),
    gone: async (id) => void log.push(`gone ${id}`),
    during: (fn) => fn(),
    claimed: (id) => (log.push(`claimed ${id}`), record),
    turn: (_s, fn) => fn(),
  } as Partial<SandboxSpares> as SandboxSpares;
  const started: Started = { record, run: `/run/sp/sandbox/${ID}`, sock: cold.sock, session: spec, resumed: true, abandon: async () => void log.push('abandoned') };
  const sandbox: SandboxStarts = { start: async () => (log.push('cold start'), started) };
  const d = {
    tm, sandbox, spares, image: 'ghcr.io/x/y:64a672bb773b059c', launch: { mode: 'podman' }, run: '/run/sp',
    pool: {
      enabled: true,
      add: (r: Runner) => pool.add(r),
      changed: () => {},
      take: (kind: string | undefined) => {
        log.push(`take of kind ${kind}`);
        const r = [...pool][0];
        return r ? (pool.delete(r), r) : 'none';
      },
    },
    serveTokens: (run: string, id: string) => (log.push(`tokens ${run} ${id}`), { close: () => void log.push('tokens closed') }),
    creds: () => undefined,
    models: {
      up: true, canSpare: () => !o.noSpares, kind: (s: { sessionId: string }) => `kind-of-${s.sessionId}`, forRunner: () => o.creds,
      claim: async (id: string, { sessionId }: { sessionId: string }, harness: string) => {
        proxy.push(`claim ${id} ${sessionId} ${harness} after ${log.at(-1)}`);
        if (o.unbound) throw new Error('the model proxy did not bind it');
      },
    },
    register: (r: Runner) => void log.push(`registered ${r.sessionId}`), closed: () => {}, exit: (s: net.Socket) => (send(s, { t: 'exit' }), log.push('exit sent'), s.end()),
    message: (r: Runner, m: RunnerToHost) => (m.t === 'reply' ? r.calls.get(m.id)?.(m) : m.t === 'report' ? void (r.report = m.report) : void log.push(`${m.t} handled for '${r.sessionId}'`)),
    stopSandbox: async (id: string) => void log.push(`stopped ${id}`),
    toGateway: (m: { t: string }) => void log.push(`gateway ${m.t}`), fillPool: () => void log.push('fill'),
  } as unknown as StartDeps;
  const starts = runnerStarts(d);
  await starts.launchSpare();
  const events = async () => (await tm.flush(), sent);
  return { log, proxy, starts, pool, spare, cold, events, tm };
}

describe('a new thread on a podman host with a spare', () => {
  it.each([
    ['could not be bound', { bind: () => Promise.reject(new Error('mount refused')) }, 'bind'],
    ['the model proxy did not bind to the session', { unbound: true }, 'refused'],
    ['refused the claim', { answer: (m: HostToRunner & { id?: string }) => (m.t === 'claim' ? ({ t: 'reply', id: m.id!, ok: false, error: 'no' } as RunnerToHost) : undefined) }, 'refused'],
  ])('a spare that %s is told to exit and removed, and the delivery starts cold', async (_n, o, reason) => {
    const t = await rig(o);
    t.log.length = 0;
    const r = await t.starts.startRunner(spec, {}, creds);
    expect(r).toMatchObject({ id: ID, sessionId: S, sock: t.cold.sock });
    expect(t.log).toEqual([`take of kind kind-of-${S}`, `bind ${ID} ${S}`, 'exit sent', `removed ${ID}`, 'tokens closed', 'cold start', `tokens /run/sp/sandbox/${ID} ${ID}`, `registered ${S}`, 'fill']);
    await vi.waitFor(() => expect(t.spare.got.at(-1)).toEqual({ t: 'exit' }));
    expect((await t.events()).find((e) => e.event_name === 'pool.spare_missed')).toMatchObject({ data: { reason } });
    expect(t.tm.dropped).toEqual({});
  });

  it('a thread that has a record resumes: the pool is not asked', async () => {
    const t = await rig({ known: true });
    t.log.length = 0;
    await t.starts.startRunner(spec, {}, creds);
    expect(t.log).toEqual(['cold start', `tokens /run/sp/sandbox/${ID} ${ID}`, `registered ${S}`, 'fill']);
    expect(t.pool.size).toBe(1);
  });

  it.each(['claude', 'codex'] as const)("a published bot's %s thread takes one like a person's, and is never sent the Slack token", async (harness) => {
    const dir = 'bot-cs_abcdefgh12345678';
    const bound = { ...record, person: dir };
    const session = { ...spec, harness, owner: { ...owner, dir } };
    const t = await rig({ creds, bind: async () => ({ record: bound, run: `/run/sp/sandbox/${ID}`, session, readyMs: 2, mountMs: 3, addMs: 4 }) });
    t.log.length = 0;
    await t.starts.startRunner(session, {}, creds);
    expect(t.log).toContain(`claimed ${ID}`);
    expect(t.log).not.toContain('cold start');
    expect(t.pool.size).toBe(0);
    const sent = t.spare.got.flatMap((m) => (m.t === 'credentials' ? [m.credentials.slack] : []));
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.every((x) => x === null)).toBe(true);
  });

  // A frame handled for the session '' would be asked of the gateway, the token broker and the previews under no thread's name.
  const asks: RunnerToHost[] = [
    { t: 'token', id: 'q1' },
    { t: 'preview', id: 'q2', req: { port: 3000 } },
    { t: 'unpreview', id: 'q3', req: { name: 'x' } },
    { t: 'secret-request', id: 'q4', req: {} as never },
    { t: 'checkout', id: 'q5', repos: ['a'] },
    { t: 'connection-request', id: 'q6', req: {} as never },
    { t: 'out-of-credits' },
    { t: 'model-denied', model: 'm', fallbackTo: 'n' },
  ];
  const refusals = ['token', 'previewed', 'previewed', 'secret-asked', 'checked-out', 'connection-asked'].map((t, i) => ({ t, id: `q${i + 1}`, error: 'this runner serves no thread' }));

  it('while it is being bound it is still nobody\'s: a token it asks for then is refused, and never asked for the session \'\'', async () => {
    let bound!: (b: Bound) => void;
    const t = await rig({ bind: () => new Promise<Bound>((r) => (bound = r)) });
    t.log.length = 0;
    const starting = t.starts.startRunner(spec, {}, creds);
    await vi.waitFor(() => expect(t.log).toContain(`bind ${ID} ${S}`));
    for (const m of asks) t.spare.say(m);
    await vi.waitFor(() => expect(t.spare.got).toEqual(refusals));
    bound({ record, run: `/run/sp/sandbox/${ID}`, session: spec, api: undefined, readyMs: 2, mountMs: 3, addMs: 4 });
    await starting;
    expect(t.log.filter((l) => l.includes('handled'))).toEqual([]);
  });

  it('a spare whose claim failed after it was bound is never registered, and is not a spare again', async () => {
    const t = await rig({ answer: (m) => (m.t === 'claim' ? [{ t: 'token', id: 'q1' }, { t: 'reply', id: m.id!, ok: false, error: 'no' }] : undefined) });
    t.log.length = 0;
    const r = await t.starts.startRunner(spec, {}, creds);
    expect(r.sock).toBe(t.cold.sock);
    expect(t.log.filter((l) => l.includes('handled'))).toEqual([`token handled for '${S}'`]);
    expect(t.pool.size).toBe(0);
  });

  it.each(['claude', 'codex'] as const)('a spare waits without the Slack token, and a %s thread that takes it has it before the claim', async (harness) => {
    const t = await rig({ creds: { ...creds, model: { refused: 'x' } } });
    await vi.waitFor(() => expect(t.spare.got).toEqual([{ t: 'credentials', credentials: { slack: null, model: { refused: 'x' } } }]));
    await t.starts.startRunner({ ...spec, harness }, {}, creds);
    const claim = t.spare.got.findIndex((m) => m.t === 'claim');
    expect(t.spare.got.slice(1, claim)).toEqual([{ t: 'credentials', credentials: creds }]);
  });
});
