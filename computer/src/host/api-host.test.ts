import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/socket.js';
import { loadResult, saveResult } from '../api/subagent-results.js';
import { openLog, turn } from '../api/testing.js';
import { type CallOutcome, RECORD_METHOD, type SubscribeOptions } from '../api/writer.js';
import type { ApiActor, GatewayToHost, HostToGateway, JournalEvent, SessionSpec } from '../protocol.js';
import { apiHost, type ApiHostDeps, type StartOptions, type WireHooks, type WireLinkLike } from './api-host.js';
import { mintId } from '../session-ids.js';
import { workRunning } from './runner-api.js';

const S = 'cs_0000000000000001';
const actor: ApiActor = { id: 'usr_1', name: 'Ada', via: 'api', client: null };
const owner = { userId: 'usr_1', name: 'Ada', email: 'ada@example.com', dir: 'user-usr_1', gitName: 'Ada', gitEmail: 'ada@example.com' };
const spec: SessionSpec = { key: S, kind: 'api', sessionId: S, owner, title: 'hi', mode: 'default' } as SessionSpec;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const welcome = (protocol: number, extra: object = {}) =>
  ({ t: 'welcome', protocol, credentials: {}, people: [{ ...owner, admin: true }], ...extra }) as unknown as GatewayToHost;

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
    setAdmins: (a) => wireCalls.push(`admins ${a.join(',')}`),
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
  it('answers `start` with `started` and the runner status, or the error', async () => {
    const t = setup();
    t.a.onGateway(welcome(4));
    expect(t.a.onGateway({ t: 'start', id: 's1', session: spec, epoch: 1, lastSeq: 0, secrets: [] })).toBe(true);
    await tick();
    expect(t.started[0].spec).toEqual({ ...spec, role: null });
    expect(t.sent).toContainEqual({ t: 'started', id: 's1', sessionId: S, status: 'idle' });
    const f = setup({ start: async () => Promise.reject(new Error('no fork')) });
    f.a.onGateway(welcome(4));
    f.a.onGateway({ t: 'start', id: 's2', session: spec, epoch: 1, lastSeq: 0 });
    await tick();
    expect(f.sent).toMatchObject([{ t: 'started', id: 's2', status: 'suspended', error: { code: 'internal', message: 'no fork' } }]);
    await t.a.stop();
    await f.a.stop();
  });

  it("a push right after a create without a message waits for the session's fork (the `start` being served)", async () => {
    let forked: string | undefined;
    let forkDone = () => {};
    const fork = new Promise<void>((r) => (forkDone = r));
    const t = setup({ start: async () => (await fork, (forked = '/forks/s1'), 'idle'), forkPath: () => forked });
    t.a.onGateway(welcome(4));
    t.a.onGateway({ t: 'start', id: 's1', session: spec, epoch: 1, lastSeq: 0 });
    let ws: unknown = 'pending';
    void Promise.resolve(t.a.hooks.workspace(S)).then((w) => (ws = w));
    await tick(5);
    expect(ws).toBe('pending');
    forkDone();
    await tick(5);
    expect(ws).toEqual({ forkPath: '/forks/s1', owner: 'usr_1' });
    expect(await t.a.hooks.workspace('cs_unknown0000000')).toBeUndefined();
    await t.a.stop();
  });

  it('serves a session with no runner from the host writer, hands it off to a runner it mints for, then serves from the runner', async () => {
    const t = setup();
    t.a.onGateway(welcome(4, { wire: { key: 'k' } }));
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
    expect(t.wireCalls).toEqual(expect.arrayContaining(['key k', 'admins usr_1', `moved ${S}`]));
    await t.a.stop();
  });

  it("binds the session's model before a call reaches its live runner: an opc turn after a host and model proxy restart (model-access.ts `called`)", async () => {
    let bound = () => {};
    const routed: string[] = [];
    const t = setup({ routed: (id) => (routed.push(id), new Promise<void>((r) => (bound = r))) });
    t.a.onGateway(welcome(4, { wire: { key: 'k' } }));
    await t.a.mint(spec, 'beef');
    t.a.up('beef'); // found running after the restart: no delivery, no start
    let where: unknown = 'pending';
    void Promise.resolve(t.a.hooks.where(S)).then((w) => (where = w));
    await tick(5);
    expect(routed).toEqual(['beef']);
    expect(where).toBe('pending'); // the client is not handed the runner until its bind is answered
    bound();
    await tick(5);
    expect(where).toMatchObject({ writer: 'runner' });
    t.a.onGateway(api('a1', 'turns.send', { session: spec }));
    await tick(5);
    expect(t.runner.calls).toEqual([]); // a gateway `api` call waits for it too
    bound();
    await tick(5);
    expect(routed).toEqual(['beef', 'beef']);
    expect(t.runner.calls).toEqual(['turns.send']);
    expect(results(t.sent)).toHaveLength(1);
    await t.a.stop();
  });

  it('journals the relay\'s terminal and upload events through the session\'s writer, with their actor', async () => {
    const t = setup();
    t.a.onGateway(welcome(4));
    t.a.onGateway(api('a1', 'sessions.get', { session: spec, epoch: 1, lastSeq: 0 }));
    await tick(5);
    expect(await t.a.hooks.record(S, 'terminal.opened', { terminalId: 'tm_1', command: null }, actor)).toBe(1);
    expect(t.host.calls).toContain(RECORD_METHOD);
    expect(await t.a.hooks.record('cs_0000000000000009', 'files.pushed', {}, actor)).toBeUndefined();
    await t.a.stop();
  });

  it('journals an upload to a session whose runner is gone through the host\'s writer, which it opens for it', async () => {
    const t = setup();
    t.a.onGateway(welcome(4));
    t.a.onGateway({ t: 'start', id: 'd1', session: spec, epoch: 1, lastSeq: 0 });
    await t.a.mint(spec, 'beef');
    t.a.up('beef');
    await tick(5);
    t.a.down('beef');
    // Nothing has asked for the session since its runner left: no writer of the host's is open.
    expect(t.host.calls).toEqual([]);
    expect(await t.a.hooks.record(S, 'files.pushed', { path: 'notes', files: 1, bytes: 9, replaced: false }, actor)).toBe(1);
    expect(t.host.calls).toEqual([RECORD_METHOD]);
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
    t.a.onGateway(welcome(6));
    const secrets = [{ name: 'ORG_TOKEN', value: 'fixture-org', scope: 'workspace' as const }];
    const model = { provider: 'anthropic' } as unknown as StartOptions['model'];
    t.a.onGateway(api('a1', 'turns.send', { session: spec, epoch: 1, lastSeq: 0, secrets, model, idempotencyKey: 'in_1' }));
    t.a.onGateway(api('a2', 'sessions.interrupt'));
    await tick(5);
    expect(started).toEqual([{ credentials: undefined, secrets, model }]);
    expect(results(t.sent)).toEqual([]); // neither reaches a writer before the start ends
    go();
    await tick(10);
    expect(results(t.sent).map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(t.runner.calls).toEqual(['turns.send', 'sessions.interrupt']);
    // A start that fails answers the call, retryable.
    const f = setup({ start: async () => Promise.reject(new Error('no fork')) });
    f.a.onGateway(welcome(6));
    f.a.onGateway(api('a3', 'turns.send', { session: spec, epoch: 1, lastSeq: 0 }));
    await tick(5);
    expect(results(f.sent)).toMatchObject([{ id: 'a3', error: { code: 'unavailable', retryable: true } }]);
    // So does one that ends with no runner: the call is never queued on the host's writer to wait for one.
    const n = setup();
    n.a.onGateway(welcome(6));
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

  it('hands `watch` and `block` to the delta link', async () => {
    const t = setup();
    t.a.onGateway(welcome(6));
    expect(t.a.onGateway({ t: 'watch', sessionId: S, until: Date.now() + 1000 })).toBe(true);
    expect(t.a.onGateway({ t: 'block', sessionId: S, blockId: 'b1' })).toBe(true);
    await t.a.stop();
  });

  it("after a restart, tells a terminal a session it has only a journal of is not running, not unknown", async () => {
    const t = setup();
    // Suspended before this host booted: its journal is on disk, its spec is not in memory.
    mkdirSync(path.join(t.root, 'data', 'journals', S), { recursive: true });
    writeFileSync(path.join(t.root, 'data', 'journals', S, `${S}.jsonl`), '');
    t.a.onGateway(welcome(4));
    await tick(5);
    expect(await t.a.hooks.workspace(S)).toBeUndefined();
    expect(await t.a.hooks.known(S)).toBe(true);
    expect(await t.a.hooks.known('cs_00000000000000000000')).toBe(false);
    await t.a.stop();
  });

  it('opens no host writer while a start of the session is in flight, however long it takes; the start\'s end, not a timer, lets it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let hooks: WireHooks | undefined;
      const t = setup({ wire: async (h) => ((hooks = h), { setKey() {}, setAccess() {}, setAdmins() {}, revoked() {}, moved() {}, close: async () => {} }) });
      t.a.onGateway(welcome(4, { wire: { key: 'k' } }));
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
      t.a.startEnded({ ...spec, sessionId: undefined });
      await t.a.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a host whose key is new (the one before was lost or never saved) takes no runner it finds: each would refuse its calls', async () => {
    const t = setup();
    await t.a.mint(spec, 'beef');
    await t.a.stop();
    const u = setup(); // another state dir: a new key
    expect(u.a.up('beef', { sessionId: S })).toBe(false); // register stops it; the next call cold-starts
    expect(u.a.sessionOf('beef')).toBeUndefined();
    await u.a.stop();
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
    u.a.onGateway(welcome(4));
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
      retireSession: async (sessionId, key) => (stops.push(`${sessionId} ${key}`), n === 1 ? ['old1'] : []),
    });
    t.a.onGateway(welcome(4));
    t.a.onGateway(api('a1', 'turns.send', { session: spec }));
    await tick(10);
    expect(stops).toEqual([`${S} ${spec.key}`]);
    expect(n).toBe(2);
    expect(results(t.sent)).toEqual([{ t: 'api-result', id: 'a1', result: { delivery: 'queued', seq: 1 } }]);
    const f = setup({ retireSession: async () => [] });
    f.a.onGateway(welcome(4));
    f.a.onGateway(api('a2', 'turns.send', { session: spec }));
    await tick(10);
    expect(f.started).toHaveLength(1);
    expect(results(f.sent)).toMatchObject([{ id: 'a2', error: { code: 'unavailable', message: 'The agent could not be started: no runner came', retryable: true } }]);
    await t.a.stop();
    await f.a.stop();
  });

  it('mirrors the runner, then the host writer once it exits; forwards access and revocations to the relay', async () => {
    const t = setup();
    t.a.onGateway(welcome(4, { wire: { key: 'k' } }));
    t.a.onGateway({ t: 'start', id: 'd1', session: spec, epoch: 1, lastSeq: 0 });
    await t.a.mint(spec, 'beef');
    t.a.up('beef');
    await tick(5);
    t.runner.append('turn.completed');
    expect(t.sent.filter((m) => m.t === 'journal')).toMatchObject([{ sessionId: S, epoch: 1, events: [{ seq: 1 }] }]);
    t.a.down('beef');
    expect(t.runner.subs.size).toBe(0);
    t.a.onGateway({ t: 'access', access: { sessionId: S, owner: 'usr_1', members: null } });
    t.a.onGateway({ t: 'revoked', keyId: 'key_1' });
    expect(t.wireCalls).toEqual(expect.arrayContaining([`access ${S}`, 'revoked key_1']));
    expect(await t.a.hooks.where(S)).toMatchObject({ writer: 'host', socket: path.join(t.root, 'runners', `${S}.api.sock`) });
    await t.a.stop();
  });

  it('keys the relay from a later `previews` frame when the welcome carried no wire key, and a keyless welcome keeps it', async () => {
    const t = setup();
    expect(t.a.onGateway(welcome(4))).toBe(false); // the organization's tunnel did not exist yet
    await tick();
    expect(t.wireCalls).toContain('key null');
    const previews = (key: string) => ({ t: 'previews', preview: { tunnelToken: 't', key, ports: [] } }) as GatewayToHost;
    expect(t.a.onGateway(previews('k'))).toBe(false); // main still configures the tunnel
    expect(t.a.onGateway(previews('k'))).toBe(false);
    expect(t.wireCalls.filter((c) => c.startsWith('key '))).toEqual(['key null', 'key k']);
    t.a.onGateway(welcome(4, { definition: {} })); // a later welcome without `wire` keeps it
    expect(t.wireCalls.filter((c) => c.startsWith('key ')).at(-1)).toBe('key k');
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
    t.a.onGateway(welcome(6));
    expect(t.sent.filter((m) => m.t === 'journal').at(-1)).toMatchObject({ sessionId: S, epoch: 2, events: [{ seq: 1 }, { seq: 2 }] });
    t.a.onGateway({ t: 'journal-ack', sessionId: S, epoch: 2, seq: 2 });
    expect(t.a.bridge.state(S)).toBeUndefined();
    expect(existsSync(path.join(root, 'data', 'journals'))).toBe(true);
    await t.a.stop();
  });
});

describe('journals from before the directory per session (work 103 C8)', () => {
  it('are moved once at host start, read by the hello and the boot scan, and still there after a restart; a new session writes nested', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'apihost-'));
    dirs.push(root);
    const dataDir = path.join(root, 'data');
    const jdir = path.join(dataDir, 'journals');
    mkdirSync(jdir, { recursive: true });
    // An old host's session, as it left it: journal, checkpoint and a result directly in journals/.
    const flat = path.join(jdir, `${S}.jsonl`);
    const old = await openLog(flat, S, { epoch: 2 });
    turn(old);
    old.checkpoint();
    const sa = mintId('sa');
    saveResult(flat, sa, 'whole');
    await old.release();
    const nested = path.join(jdir, S, `${S}.jsonl`);

    const first = setup({ dataDir, scan: undefined });
    expect(readdirSync(jdir)).toEqual([S]);
    expect(readdirSync(path.join(jdir, S)).sort()).toEqual([`${S}.jsonl`, `${S}.jsonl.ckpt`, `${S}.jsonl.results`]);
    expect(first.a.journals()).toMatchObject([{ sessionId: S, epoch: 2, lastSeq: 4 }]);
    const found = await first.a.boot();
    expect(found).toMatchObject([{ sessionId: S, file: nested, epoch: 2 }]);
    const settled = found[0].lastSeq;
    await first.a.stop();

    // The host restarts: nothing is flat, nothing moves, the same journal is read.
    const second = setup({ dataDir, scan: undefined });
    expect(readdirSync(jdir)).toEqual([S]);
    expect(second.a.journals()).toMatchObject([{ sessionId: S, epoch: 2, lastSeq: settled }]);
    expect(await second.a.boot()).toMatchObject([{ sessionId: S, file: nested, lastSeq: settled }]);
    expect(loadResult(nested, sa)).toBe('whole');
    // A runner minted for it, and one for a session with no journal yet, are given the nested path, in a directory that exists.
    second.a.onGateway(welcome(4));
    expect((await second.a.mint(spec, 'beef'))?.journal).toBe(nested);
    const S2 = mintId('cs');
    const fresh = await second.a.mint({ ...spec, sessionId: S2, key: 'k2' }, 'cafe');
    expect(fresh?.journal).toBe(path.join(jdir, S2, `${S2}.jsonl`));
    const log = await openLog(fresh!.journal, S2);
    turn(log);
    await log.release();
    expect(readdirSync(jdir).sort()).toEqual([S, S2].sort());
    expect(second.a.journals().map((j) => j.sessionId).sort()).toEqual([S, S2].sort());
    await second.a.stop();
  });
});

describe('workRunning', () => {
  it('keeps a runner awake while its report counts running subagents or uploads; an older runner reports none', () => {
    const r = { key: S, status: 'idle' } as const;
    expect(workRunning(undefined)).toBe(false);
    expect(workRunning(r)).toBe(false);
    expect(workRunning({ ...r, subagents: 0 } as typeof r)).toBe(false);
    expect(workRunning({ ...r, subagents: 2 } as typeof r)).toBe(true);
    expect(workRunning({ ...r, uploads: 1 } as typeof r)).toBe(true);
  });
});
