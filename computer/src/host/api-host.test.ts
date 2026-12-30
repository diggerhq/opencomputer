import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/socket.js';
import { type CallOutcome, RECORD_METHOD, type SubscribeOptions } from '../api/writer.js';
import type { GatewayToHost, HostToGateway } from '../gateway-protocol.js';
import type { ApiActor, JournalEvent, SessionSpec } from '../protocol.js';
import { storageNames } from '../workspaces/clones.js';
import { apiHost, type ApiHostDeps, type StartOptions, type WireHooks, type WireLinkLike } from './api-host.js';

const S = 'cs_0000000000000001';
const actor: ApiActor = { id: 'usr_1', name: 'Ada', via: 'api', client: null };
const home = { name: 'Ada', email: 'ada@example.com', dir: 'user-usr_1', gitName: 'Ada', gitEmail: 'ada@example.com' };
const owner = { id: 'usr_1', ...home };
const spec: SessionSpec = { sessionId: S, storage: storageNames({ key: S }), owner, origin: { type: 'api' }, delivery: { mode: 'plain', generation: 0 }, title: 'hi', mode: 'default' };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const welcome = (extra: object = {}) =>
  ({ t: 'welcome', protocol: 9, credentials: { slack: null }, people: [home], ...extra }) as unknown as GatewayToHost;

/** A writer with its journal in memory (the host's session-writer, or a runner's behind a fake socket). */
function memWriter(name: string, from = 0) {
  const journal: JournalEvent[] = [];
  const subs = new Set<SubscribeOptions>();
  const calls: string[] = [];
  let handedOff = false;
  const append = (type: string) => {
    const e: JournalEvent = { id: `ev_${name}${journal.length}`, seq: from + journal.length + 1, createdAt: '', sessionId: S, turnId: null, type, actor: null, data: {} };
    journal.push(e);
    for (const s of subs) s.onEvent(e);
    return e;
  };
  return {
    journal, subs, calls, append,
    get handedOff() {
      return handedOff;
    },
    sessionId: S,
    async call(method: string): Promise<CallOutcome> {
      calls.push(method);
      if (method === 'turns.send') return { result: { delivery: 'queued', seq: append('turn.queued').seq } };
      if (method === RECORD_METHOD) return { result: { seq: append(method).seq } };
      return { result: { by: name } };
    },
    subscribe(o: SubscribeOptions) {
      for (const e of journal) if (e.seq > (o.after ?? 0)) o.onEvent(e);
      subs.add(o);
      return { attached: { session: {}, after: o.after ?? 0, lastSeq: from + journal.length, epoch: 1 }, ack() {}, close: () => subs.delete(o) };
    },
    async handOff() {
      handedOff = true;
      for (const s of [...subs]) {
        subs.delete(s);
        s.onDetached('moved');
      }
    },
  };
}

/** A dial that reaches `w` as a socket client would. */
const dialTo = (w: ReturnType<typeof memWriter>, dialled: string[]) => async (p: string, token: string): Promise<ApiClient> => {
  dialled.push(`${path.basename(p)} ${token.length}`);
  let h: SubscribeOptions | undefined;
  return {
    call: (m) => w.call(m),
    subscribe: async (o) => {
      h = o;
      return { attached: w.subscribe(o).attached };
    },
    ack() {},
    close: () => void (h && w.subs.delete(h)),
    closed: new Promise(() => {}),
  };
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function setup(o: Partial<ApiHostDeps> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'apihost-'));
  dirs.push(root);
  const sent: HostToGateway[] = [];
  const started: { spec: SessionSpec; o: StartOptions }[] = [];
  const host = memWriter('host');
  const runner = memWriter('runner');
  const opened: unknown[] = [];
  const dialled: string[] = [];
  const wireCalls: string[] = [];
  const wire: WireLinkLike = {
    setKey: (k) => wireCalls.push(`key ${k}`),
    setAccess: (a) => wireCalls.push(`access ${a.sessionId}`),
    revoked: (k) => wireCalls.push(`revoked ${k}`),
    moved: (s) => wireCalls.push(`moved ${s}`),
    close: async () => {},
  };
  const a = apiHost({
    dataDir: path.join(root, 'data'), stateDir: path.join(root, 'state'), runnersDir: path.join(root, 'runners'),
    send: (m) => (sent.push(m), true),
    start: async (s, so) => (started.push({ spec: s, o: so }), 'idle'),
    openHostWriter: async (ho) => (opened.push(ho), host),
    dial: dialTo(runner, dialled),
    wire: async () => wire,
    scan: async () => [],
    flushMs: 1,
    ...o,
  });
  return { root, a, sent, started, host, runner, opened, dialled, wireCalls };
}

const api = (id: string, method: string, extra: object = {}) =>
  ({ t: 'api', id, sessionId: S, method, params: {}, actor, member: 'usr_1', ...extra }) as GatewayToHost;
const results = (sent: HostToGateway[]) => sent.flatMap((m) => (m.t === 'api-result' ? [m] : []));

describe('apiHost', () => {
  it('starts a session as the published bot its frame names, and refuses one whose frame and owner do not say the same bot', async () => {
    const t = setup();
    t.a.onGateway(welcome());
    const bot = { id: 'cs_bot1', revision: 1, repos: [] };
    const its = { ...spec, owner: { ...owner, id: 'bot:cs_bot1', dir: 'bot-cs_bot1' } };
    t.a.onGateway({ t: 'start', id: 's1', session: its, bot, epoch: 1, lastSeq: 0 });
    t.a.onGateway({ t: 'start', id: 's2', session: its, epoch: 1, lastSeq: 0 }); // its folder, and not said
    t.a.onGateway({ t: 'start', id: 's3', session: spec, bot, epoch: 1, lastSeq: 0 }); // a person's folder
    t.a.onGateway(api('a1', 'turns.send', { session: its }));
    await tick(5);
    expect(t.started).toEqual([{ spec: its, o: { bot, secrets: expect.any(Function) } }]);
    expect(t.sent.flatMap((m) => (m.t === 'started' && m.error ? [[m.id, m.error.message]] : []))).toEqual([
      ['s2', "a published bot's folder, and no bot named"], ['s3', "a published bot, and another's folder"]]);
    expect(results(t.sent).map((m) => [m.id, m.error?.message])).toEqual([['a1', expect.stringMatching(/no bot named/)]]);
  });

  it('serves a session with no runner from the host writer, hands it off to a runner it mints for, then serves from the runner', async () => {
    const t = setup();
    t.a.onGateway(welcome({ wire: { key: 'k' } }));
    t.a.onGateway(api('a1', 'sessions.update', { session: spec, epoch: 3, lastSeq: 7 }));
    await tick(5);
    expect(t.opened).toMatchObject([{ sessionId: S, epoch: 3, lastSeq: 7, seed: { owner: { id: 'usr_1' } } }]);
    expect(results(t.sent)).toEqual([{ t: 'api-result', id: 'a1', result: { by: 'host' } }]);
    const ra = await t.a.mint(spec, 'beef');
    expect(t.host.handedOff).toBe(true);
    expect(ra).toMatchObject({ sessionId: S, epoch: 3, lastSeq: 7, socket: path.join(t.root, 'runners', 'beef.api.sock') });
    expect(ra?.token).toHaveLength(43);
    expect(ra?.journal).toBe(path.join(t.root, 'data', 'journals', S, `${S}.jsonl`));
    expect(statSync(path.dirname(ra!.journal)).mode & 0o7777).toBe(0o2770); // made for the runner, which cannot
    // A call while the runner starts waits for it, then goes to it.
    t.a.onGateway(api('a2', 'sessions.get'));
    await tick(5);
    expect(results(t.sent)).toHaveLength(1);
    t.a.up('beef');
    await tick(5);
    expect(results(t.sent)[1]).toEqual({ t: 'api-result', id: 'a2', result: { by: 'runner' } });
    expect(t.dialled[0]).toBe('beef.api.sock 43');
    expect(await t.a.hooks.where(S)).toMatchObject({ writer: 'runner', token: ra?.token, epoch: 3 });
    expect(t.wireCalls).toEqual(expect.arrayContaining(['key k', `moved ${S}`]));
    await t.a.stop();
  });

  // A secret taken off while its session starts: the runner is told the set of then, not the one its start came with.
  it('gives a start the newest secrets as it asks for them, whatever order the sets arrive in, and keeps none once no runner is left', async () => {
    let go = () => {};
    const gate = new Promise<void>((r) => (go = r));
    const started: StartOptions[] = [];
    const t = setup({ start: async (s, o) => (started.push(o), await gate, await t.a.mint(s, 'beef'), t.a.up('beef'), 'idle') });
    t.a.onGateway(welcome());
    const secrets = [{ name: 'TOKEN', value: 'fixture-old', scope: 'bot' as const }];
    t.a.onGateway(api('a1', 'turns.send', { session: spec, epoch: 1, lastSeq: 0, secrets, secretsRev: 4 }));
    await tick(5);
    expect(started[0]!.secrets!()).toEqual(secrets);
    expect(t.a.onGateway({ t: 'secrets', sessionId: S, secrets: [], secretsRev: 5 })).toBe(false); // main tells a runner that is up
    expect(started[0]!.secrets!()).toEqual([]);
    t.a.onGateway(api('a2', 'turns.send', { session: spec, epoch: 1, lastSeq: 0, secrets, secretsRev: 4 }));
    t.a.onGateway({ t: 'secrets', sessionId: S, secrets, secretsRev: 4 });
    expect(started[0]!.secrets!()).toEqual([]);
    go();
    await tick(10);
    expect(started[1]!.secrets!()).toEqual([]);
    expect(t.a.secrets(S)).toEqual([]);
    t.a.down('beef');
    expect(t.a.secrets(S)).toBeUndefined();
    t.a.onGateway({ t: 'secrets', sessionId: S, secrets, secretsRev: 6 });
    expect(t.a.secrets(S)).toBeUndefined();
    await t.a.stop();
  });

  it('starts the runner for a `turns.send` with the frame\'s secrets and model before the call, and keeps the session\'s frames in order (protocol 6)', async () => {
    let go = () => {};
    const gate = new Promise<void>((r) => (go = r));
    const started: StartOptions[] = [];
    const t = setup({
      start: async (s, o) => {
        started.push(o);
        await gate;
        await t.a.mint(s, 'beef');
        t.a.up('beef');
        return 'idle';
      },
    });
    t.a.onGateway(welcome());
    const secrets = [{ name: 'ORG_TOKEN', value: 'fixture-org', scope: 'workspace' as const }];
    const model = { provider: 'anthropic' } as unknown as StartOptions['model'];
    t.a.onGateway(api('a1', 'turns.send', { session: spec, epoch: 1, lastSeq: 0, secrets, model, idempotencyKey: 'in_1' }));
    t.a.onGateway(api('a2', 'sessions.interrupt'));
    await tick(5);
    expect(started).toEqual([{ secrets: expect.any(Function), model }]);
    expect(started[0]!.secrets!()).toEqual(secrets);
    expect(results(t.sent)).toEqual([]); // neither reaches a writer before the start ends
    go();
    await tick(10);
    expect(results(t.sent).map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(t.runner.calls).toEqual(['turns.send', 'sessions.interrupt']);
    // A start that fails answers the call, retryable.
    const f = setup({ start: async () => Promise.reject(new Error('no fork')) });
    f.a.onGateway(welcome());
    f.a.onGateway(api('a3', 'turns.send', { session: spec, epoch: 1, lastSeq: 0 }));
    await tick(5);
    expect(results(f.sent)).toMatchObject([{ id: 'a3', error: { code: 'unavailable', retryable: true } }]);
    // So does one that ends with no runner: the call is never queued on the host's writer to wait for one.
    const n = setup();
    n.a.onGateway(welcome());
    n.a.onGateway(api('a4', 'turns.send', { session: spec, epoch: 1, lastSeq: 0 }));
    n.a.onGateway(api('a5', 'sessions.compact'));
    await tick(5);
    expect(results(n.sent)).toMatchObject([
      { id: 'a4', error: { code: 'unavailable', retryable: true } },
      { id: 'a5', error: { code: 'unavailable', retryable: true } },
    ]);
    expect(n.host.calls).toEqual([]);
    await t.a.stop();
    await f.a.stop();
    await n.a.stop();
  });

  it('opens no host writer while a start of the session is in flight, however long it takes; the start\'s end, not a timer, lets it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let hooks: WireHooks | undefined;
      const t = setup({ wire: async (h) => ((hooks = h), { setKey() {}, setAccess() {}, setAdmins() {}, revoked() {}, moved() {}, close: async () => {} }) });
      t.a.onGateway(welcome({ wire: { key: 'k' } }));
      await vi.advanceTimersByTimeAsync(0);
      await t.a.mint(spec, 'aaaa');
      let where: unknown;
      void Promise.resolve(hooks!.where(S)).then((w) => (where = w));
      // A start may wait 300 s for the image lock (sandbox/image-lock.ts) before its container is even started.
      await vi.advanceTimersByTimeAsync(301_000);
      expect(where).toBeUndefined();
      expect(t.opened).toEqual([]);
      t.a.startEnded(spec); // it failed: no runner registered
      await vi.advanceTimersByTimeAsync(0);
      expect(where).toMatchObject({ writer: 'host' });
      t.a.startEnded(spec); // twice, or for a session with no start: nothing
      t.a.startEnded({ ...spec, sessionId: 'not-a-session' });
      await t.a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a restarted host takes a runner it finds as its session\'s writer, with the token it was started with; one that names no session is not taken', async () => {
    const t = setup();
    const ra = await t.a.mint(spec, 'beef');
    await t.a.stop();
    const u = setup({ stateDir: path.join(t.root, 'state') }); // the host after it: the same key, nothing else of the one before
    expect(u.a.up('beef')).toBe(false); // not started here, and it names no session
    expect(u.a.up('beef', { sessionId: 'not-a-session' })).toBe(false);
    expect(u.a.sessionOf('beef')).toBeUndefined();
    expect(u.a.up('beef', { sessionId: S })).toBe(true);
    expect(u.a.sessionOf('beef')).toBe(S);
    expect(await u.a.hooks.where(S)).toMatchObject({ writer: 'runner', token: ra!.token, socket: path.join(u.root, 'runners', 'beef.api.sock') });
    u.a.onGateway(welcome());
    u.a.onGateway(api('a1', 'turns.send', { session: spec }));
    await tick(5);
    expect(u.started).toHaveLength(1);
    expect(results(u.sent)).toEqual([{ t: 'api-result', id: 'a1', result: { delivery: 'queued', seq: 1 } }]);
    await u.a.stop();
  });

  it('a call that needs the agent and finds a runner that is not the writer stops it and starts once more; with none to stop it is refused', async () => {
    const stops: string[] = [];
    let n = 0;
    const t = setup({
      // The first start finds a runner the API side does not have (the registries disagree); the second starts a new one.
      start: async () => (++n > 1 && (await t.a.mint(spec, 'new1'), t.a.up('new1'), t.a.startEnded(spec)), 'idle'),
      retireSession: async (sessionId) => (stops.push(sessionId), n === 1 ? ['old1'] : []),
    });
    t.a.onGateway(welcome());
    t.a.onGateway(api('a1', 'turns.send', { session: spec }));
    await tick(10);
    expect(stops).toEqual([S]);
    expect(n).toBe(2);
    expect(results(t.sent)).toEqual([{ t: 'api-result', id: 'a1', result: { delivery: 'queued', seq: 1 } }]);
    const f = setup({ retireSession: async () => [] });
    f.a.onGateway(welcome());
    f.a.onGateway(api('a2', 'turns.send', { session: spec }));
    await tick(10);
    expect(f.started).toHaveLength(1);
    expect(results(f.sent)).toMatchObject([{ id: 'a2', error: { code: 'unavailable', message: 'The agent could not be started: no runner came', retryable: true } }]);
    await t.a.stop();
    await f.a.stop();
  });

  it('stops replay only for the retired idle journal, without an ACK or a disk change', async () => {
    const t = setup({ scan: async () => [{ sessionId: S, file: '', epoch: 2, lastSeq: 1, closedTurns: [] }] });
    const dir = path.join(t.root, 'data', 'journals', S);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${S}.jsonl`);
    const lines = [{ k: 'epoch', sessionId: S, epoch: 2, startSeq: 1, at: 0 },
      { id: 'ev_1', seq: 1, sessionId: S, turnId: null, createdAt: '', type: 'runtime.suspended', data: {}, actor: null }];
    const original = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(file, original);
    await t.a.boot();
    const refusal = { t: 'journal-retired', sessionId: S, epoch: 2, lastSeq: 1, unstoredTail: 1 } as const;
    t.a.onGateway({ ...refusal, epoch: 1 });
    t.a.onGateway({ ...refusal, lastSeq: 2 });
    t.sent.length = 0;
    t.a.onGateway(welcome());
    expect(t.sent.filter((m) => m.t === 'journal')).toHaveLength(1);
    t.a.onGateway(refusal);
    t.a.onGateway(refusal);
    t.sent.length = 0;
    await t.a.boot();
    t.a.onGateway(welcome());
    expect(t.sent.filter((m) => m.t === 'journal')).toHaveLength(0);
    expect(t.a.journals()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(original);
    t.a.bridge.backlog(S, 2, 2);
    expect(t.a.bridge.state(S)).toMatchObject({ received: 2, acked: 0 });
    await t.a.stop();
  });

  it('at boot mirrors what the scan left in journals no writer holds, and sends it again on a new link', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'apihost-'));
    dirs.push(root);
    const jdir = path.join(root, 'data', 'journals', S);
    mkdirSync(jdir, { recursive: true });
    const ev = (seq: number) => JSON.stringify({ id: `ev_${seq}`, seq, createdAt: '', sessionId: S, turnId: null, type: 'turn.failed', actor: null, data: {} });
    writeFileSync(path.join(jdir, `${S}.jsonl`), `${JSON.stringify({ k: 'epoch', sessionId: S, epoch: 2, startSeq: 1, at: 0 })}\n${ev(1)}\n${ev(2)}\n`);
    const t = setup({ dataDir: path.join(root, 'data'), scan: async () => [{ sessionId: S, file: '', epoch: 2, lastSeq: 2, closedTurns: ['tn_1'] }] });
    await t.a.boot();
    await tick(5);
    expect(t.sent.filter((m) => m.t === 'journal')).toMatchObject([{ sessionId: S, epoch: 2, events: [{ seq: 1 }, { seq: 2 }] }]);
    t.a.onGateway(welcome());
    expect(t.sent.filter((m) => m.t === 'journal').at(-1)).toMatchObject({ sessionId: S, epoch: 2, events: [{ seq: 1 }, { seq: 2 }] });
    t.a.onGateway({ t: 'journal-ack', sessionId: S, epoch: 2, seq: 2 });
    expect(t.a.bridge.state(S)).toBeUndefined();
    expect(existsSync(path.join(root, 'data', 'journals'))).toBe(true);
    await t.a.stop();
  });
});
