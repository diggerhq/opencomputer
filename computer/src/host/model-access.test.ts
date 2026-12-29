// The host's model access (design C3, C4, C6) against the real model proxy:
// computer/modelproxy built into a temp directory and run on test profiles
// whose upstream nothing listens on. What the proxy holds is read from the
// hello a second binder gets, which also replaces the host's connection, so
// every peek exercises a re-hello. The relays of observed and event frames
// use the proxy's golden frames. Skipped when there is no Go toolchain.

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GatewayToHost, HostToGateway, ModelRoute } from '../gateway-protocol.js';
import type { HarnessName, HostCredentials, HostToRunner } from '../protocol.js';
import type { Telemetry } from '../telemetry/emitter.js';
import { lines } from '../ipc.js';
import { spareKind } from '../model-key.js';
import { hostModelAccess, type HostModelAccessDeps, NO_MODEL_CREDENTIAL } from './model-access.js';

const PROXY_SRC = path.resolve(import.meta.dirname, '../../modelproxy');
const GO = ['go', '/usr/local/go/bin/go'].find((g) => {
  try {
    return execFileSync(g, ['version'], { stdio: 'pipe' }) && true;
  } catch {
    return false;
  }
});

const claudeKey = { tokenEnv: 'ANTHROPIC_API_KEY' };
const profile = (harness: object) => ({ upstream: 'https://127.0.0.1:1', routes: { 'GET /v1/models': {} }, set: { 'X-Api-Key': '{token}' }, harness });
const PROFILES = {
  'claude-a': profile({ claude: claudeKey }),
  'claude-b': profile({ claude: claudeKey }),
  'claude-c': profile({ claude: { tokenEnv: 'ANTHROPIC_AUTH_TOKEN' } }),
  'codex-only': profile({ codex: {} }),
};
const route = (p: string, token = 'sk-test-1', key = `${p}-key`): ModelRoute => ({ mode: 'profile', profile: p, vars: { token }, key });
const slack = { botToken: 'xoxb', botUserId: 'B' };
// With a field no runner may get.
const creds = { slack, claudeOAuthToken: 'never-forwarded' } as HostCredentials;
const welcome = (models: Record<string, ModelRoute>) => ({ t: 'welcome', protocol: 9, credentials: creds, people: [], models }) as unknown as GatewayToHost;

let dir: string;
let bin: string;
let proxy: ChildProcess | undefined;
let cleanup: (() => unknown)[] = [];

/** `bindingsFile`: the table a restart restores, every entry known and not credentialed (computer/modelproxy/persist.go). */
async function startProxy(bindingsFile = '', identity = 'cgroup') {
  const control = path.join(dir, 'control.sock');
  rmSync(control, { force: true });
  proxy = spawn(bin, ['-profiles', path.join(dir, 'profiles'), '-api-socket', path.join(dir, 'api.sock'), '-control-socket', control,
    '-identity', identity, '-bindings-file', bindingsFile, '-hold-timeout', '1s', '-drain-timeout', '1s'], { stdio: 'ignore' });
  await vi.waitFor(() => expect(existsSync(control)).toBe(true), { timeout: 5000 });
}
async function stopProxy() {
  const p = proxy;
  proxy = undefined;
  if (!p || p.exitCode !== null) return;
  await new Promise((r) => (p.once('exit', r), p.kill('SIGKILL')));
}

/** Every host model access under test that is not stopped: how often it dialled, and whether it is up. */
const hosts = new Set<{ dials: number; up: () => boolean }>();

/**
 * What the proxy holds, from the hello a new binder gets. That replaces each live host's connection:
 * resolves once every one dialled again and is up (its re-sent binds are on their way).
 */
async function peek(): Promise<{ caller: string; sessionKey: string; mode: string; profile?: string; key?: string }[]> {
  const before = [...hosts].map((h) => [h, h.dials] as const);
  const bindings = await new Promise<{ caller: string; sessionKey: string; mode: string; profile?: string; key?: string }[]>((resolve, reject) => {
    const s = net.createConnection(path.join(dir, 'control.sock'));
    s.on('error', reject);
    lines(s, (m) => m.t === 'hello' && (s.destroy(), resolve(m.bindings)));
  });
  for (const [h, n] of before) if (hosts.has(h)) await vi.waitFor(() => expect(h.dials > n && h.up()).toBe(true), { timeout: 8000 });
  return bindings;
}

/** Bind callers as another host did before this one, over the control socket. */
async function seed(binds: { caller: string; sessionKey: string; route: ModelRoute }[], release: string[] = []) {
  const s = net.createConnection(path.join(dir, 'control.sock'));
  let bound = 0;
  await new Promise<void>((resolve, reject) => {
    s.on('error', reject);
    lines(s, (m) => {
      // Its own answers only: a host stopped just before may have left binds in its connection, and what the proxy says to those comes here too.
      const own = binds.some((b) => b.caller === m.id);
      if (own && m.t === 'refused') reject(new Error(m.code));
      if (own && m.t === 'bound' && ++bound === binds.length) resolve();
      if (m.t !== 'hello') return;
      for (const caller of release) s.write(`${JSON.stringify({ t: 'release', caller })}\n`);
      for (const { caller, sessionKey, route: { mode: _, ...r } } of binds as { caller: string; sessionKey: string; route: Extract<ModelRoute, { mode: 'profile' }> }[])
        s.write(`${JSON.stringify({ t: 'bind', id: caller, caller, sessionKey, profile: r.profile, vars: r.vars, key: r.key })}\n`);
    });
  });
  s.destroy();
}

/** A model request as a runner makes it: 401 when refused, 502 when it got as far as the upstream, which is not there. */
const request = () =>
  new Promise<number>((resolve, reject) => {
    const r = http.get({ socketPath: path.join(dir, 'api.sock'), path: '/v1/models', headers: { 'x-api-key': 'ssh-placeholder' }, agent: false }, (res) => (res.resume(), resolve(res.statusCode!)));
    r.on('error', reject);
  });

interface FakeRunner { id: string; sessionId: string; sock: net.Socket; harness?: HarnessName; sent: HostToRunner[] }
function fakeRunner(id: string, harness?: HarnessName): FakeRunner {
  const sent: HostToRunner[] = [];
  const sock = new net.Socket();
  Object.assign(sock, { writable: true, write: (d: string) => (sent.push(JSON.parse(d)), true) });
  return { id, sessionId: 'cs_1', sock, harness, sent };
}

function setup(o: Partial<HostModelAccessDeps> = {}) {
  const runners = new Map<string, FakeRunner>();
  const out: HostToGateway[] = [];
  const emit = vi.fn();
  const deps = {
    controlSocket: path.join(dir, 'control.sock'),
    modelSocket: '/run/test/api.sock',
    toGateway: (m: HostToGateway) => out.push(m),
    runner: (s: { sessionId: string }) => runners.get(s.sessionId),
    creds: () => creds,
    exit: vi.fn(),
    unitExists: vi.fn(async () => true),
    rehello: vi.fn(),
    tm: { emit } as unknown as Telemetry,
    ...o,
  };
  const host = { dials: 0, up: () => a.up };
  const a = hostModelAccess({ ...deps, proxy: { connect: (p) => (host.dials++, net.createConnection(p)) } });
  hosts.add(host);
  const stop = a.stop;
  a.stop = () => (hosts.delete(host), stop());
  cleanup.push(() => a.stop());
  /** A runner `id` on `harness` serves `sessionId` and is bound. */
  const register = async (sessionId: string, id: string, harness: HarnessName = 'claude') => {
    const r = fakeRunner(id, harness);
    runners.set(sessionId, r);
    a.registered({ sessionId }, id, harness);
    await a.ready({ sessionId });
    return r;
  };
  const up = () => vi.waitFor(() => expect(a.up).toBe(true), { timeout: 8000 });
  return { a, deps, runners, out, emit, register, up };
}

const held = async (caller: string) => (await peek()).find((b) => b.caller === caller);

describe.skipIf(!GO)('host model access against the real model proxy', () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'hma-'));
    bin = path.join(dir, 'oc-modelproxy');
    execFileSync(GO!, ['build', '-o', bin, '.'], { cwd: PROXY_SRC, env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'pipe' });
    mkdirSync(path.join(dir, 'profiles'));
    writeFileSync(path.join(dir, 'profiles', 'test.json'), JSON.stringify(PROFILES));
    await startProxy();
  }, 180_000);
  afterEach(async () => {
    for (const c of cleanup.reverse()) await c();
    cleanup = [];
    if (!proxy) await startProxy();
  });
  afterAll(async () => {
    await stopProxy();
    rmSync(dir, { recursive: true, force: true });
  });

  it('bind: a registered runner is bound to its session route, `model-bound` is relayed, and the runner gets C4 and no value', async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.register('s1', 'r1');
    expect(t.out).toContainEqual({ t: 'model-bound', sessionId: 's1', mode: 'profile', profile: 'claude-a', key: 'claude-a-key' });
    expect(await held('r1')).toEqual({ caller: 'r1', sessionKey: 's1', mode: 'profile', profile: 'claude-a', key: 'claude-a-key' });
    const c = t.a.forRunner({ sessionId: 's1' }, creds)!;
    expect(c).toEqual({ slack, model: { profile: 'claude-a', key: 'claude-a-key', harness: claudeKey,
      endpoint: { unixSocket: '/run/test/api.sock' }, placeholder: 'ssh-placeholder' } });
    expect(JSON.stringify(c)).not.toMatch(/sk-test|never-forwarded/);
    expect(t.a.profiles()?.map((p) => p.name)).toEqual(['claude-a', 'claude-b', 'claude-c']); // codex-only: no Codex binary
  });

  it('rebind: an equal harness object rebinds in place and pushes C4; another exits the runner; a refusal only rebinds', async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    const r = await t.register('s3', 'r3');
    await t.a.delivered({ sessionId: 's3' }, undefined, 'claude');
    t.a.onGateway({ t: 'model', sessionId: 's3', model: route('claude-b', 'sk-test-2') });
    await t.a.ready({ sessionId: 's3' });
    expect(await held('r3')).toMatchObject({ sessionKey: 's3', profile: 'claude-b', key: 'claude-b-key' });
    expect(r.sent.at(-1)).toMatchObject({ t: 'credentials', credentials: { model: { profile: 'claude-b' } } });
    expect(t.deps.exit).not.toHaveBeenCalled();

    // The same route again changes nothing. (held() reconnects, and the host binds again: wait for that first.)
    await t.a.ready({ sessionId: 's3' });
    const n = r.sent.length;
    await t.a.delivered({ sessionId: 's3' }, route('claude-b', 'sk-test-2'), 'claude');
    expect(r.sent.length).toBe(n);

    await t.up();
    t.a.onGateway({ t: 'model', sessionId: 's3', model: route('claude-c') });
    await t.a.ready({ sessionId: 's3' });
    expect(t.deps.exit).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's3' }));
    expect(await held('r3')).toMatchObject({ profile: 'claude-c' });

    await t.up();
    t.a.onGateway({ t: 'model', sessionId: 's3', model: { mode: 'refuse', reason: 'limit' } });
    await t.a.ready({ sessionId: 's3' });
    expect(t.deps.exit).toHaveBeenCalledTimes(1);
    expect((await held('r3'))?.mode).toBe('refuse');
  });

  it('a `credentials` frame replaces `models` and rebinds the sessions that run on it, not those with their own route', async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.register('on-models', 'r-m');
    t.a.onGateway({ t: 'model', sessionId: 'own', model: route('claude-a', 'sk-own', 'own-key') });
    await t.register('own', 'r-o');
    t.a.onGateway({ t: 'credentials', credentials: creds, models: { claude: route('claude-b') } as never });
    await t.a.ready({ sessionId: 'on-models' });
    const b = await peek();
    expect(b.find((x) => x.caller === 'r-m')).toMatchObject({ profile: 'claude-b' });
    expect(b.find((x) => x.caller === 'r-o')).toMatchObject({ profile: 'claude-a', key: 'own-key' });
  });

  it('a proxy and host restart (a release switch): a found runner on `models` is bound again at once, one on its own route at its first API call', async () => {
    const file = path.join(dir, 'bindings.json');
    await stopProxy();
    await startProxy(file);
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.register('s8', 'r8');
    t.a.onGateway({ t: 'model', sessionId: 'api', model: route('claude-a', 'sk-own', 'own-key') });
    await t.register('api', 'r9');
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain('own-key'), { timeout: 8000 });
    t.a.stop();
    await stopProxy();
    await startProxy(file); // its bindings come back from disk, without their variables

    const u = setup();
    const runners = [['s8', fakeRunner('r8')], ['api', fakeRunner('r9')]] as const;
    for (const [k, r] of runners) u.runners.set(k, r), u.a.registered({ sessionId: k }, r.id, 'claude', true); // found before the proxy and the gateway say hello
    await u.up();
    expect(u.out).toEqual([]);
    u.a.onGateway(welcome({ claude: route('claude-a') }));
    await u.a.ready({ sessionId: 's8' });
    expect(u.out).toEqual([{ t: 'model-bound', sessionId: 's8', mode: 'profile', profile: 'claude-a', key: 'claude-a-key' }]);
    expect(u.a.forRunner({ sessionId: 's8' }, creds)?.model).toMatchObject({ profile: 'claude-a' });
    expect(u.a.forRunner({ sessionId: 'api' }, creds)?.model).toBeUndefined(); // on another credential: kept until its own route comes

    // An opc turn reaches its runner over the session API, with no delivery (api-host.ts `routed`): it is bound before the call goes on.
    await u.a.called({ sessionId: 'api' });
    expect(u.out.at(-1)).toEqual({ t: 'model-bound', sessionId: 'api', mode: 'profile', profile: 'claude-a', key: 'claude-a-key' });
    expect(u.a.forRunner({ sessionId: 'api' }, creds)?.model).toMatchObject({ profile: 'claude-a' });
    const n = u.out.length;
    await u.a.called({ sessionId: 'api' }); // a runner already settled: nothing again
    expect(u.out.length).toBe(n);
    await stopProxy();
    rmSync(file, { force: true });
  }, 30_000);

  // Two sessions, on `models` and on its own route, as the host before this one bound them; then the host restarts.
  const A = { sessionId: 'cs_aaaaaaaaaaaaaaaa' };
  const B = { sessionId: 'cs_bbbbbbbbbbbbbbbb' };
  const ownRoute = route('claude-a', 'sk-own', 'own-key');
  const bound = [
    { caller: 'ra', sessionKey: A.sessionId, route: route('claude-a') },
    { caller: 'rb', sessionKey: B.sessionId, route: ownRoute },
  ];
  const listed = async () => (await peek()).filter((b) => b.caller === 'ra' || b.caller === 'rb').sort((x, y) => (x.caller < y.caller ? -1 : 1));
  const asListed = bound.map((b) => ({ caller: b.caller, sessionKey: b.sessionKey, mode: 'profile', profile: 'claude-a', key: b.route.mode === 'profile' ? b.route.key : '' }));
  /** This host, started with both runners there. */
  function restarted() {
    const t = setup();
    for (const [s, id] of [[A, 'ra'], [B, 'rb']] as const) t.runners.set(s.sessionId, fakeRunner(id)), t.a.registered(s, id, 'claude', true);
    return t;
  }

  it('a host restart keeps every binding: the same names and credentials, before a delivery and after it', async () => {
    await seed(bound);
    const t = restarted();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.a.ready(A);
    expect(await listed()).toEqual(asListed);
    await t.up();
    expect((await t.a.delivered(B, ownRoute))?.model).toMatchObject({ profile: 'claude-a', key: 'own-key' });
    expect((await t.a.delivered(A, undefined))?.model).toMatchObject({ profile: 'claude-a', key: 'claude-a-key' });
    expect(await listed()).toEqual(asListed);
    expect(t.emit.mock.calls.filter(([n, f]) => n === 'model.profile_refused' || (f as { data?: { action?: string } }).data?.action === 'release')).toEqual([]);
  });

  it.each([['its id', A.sessionId], ["what a release before 9 called it", 'C1:1.1']])('a turn after a restart is not refused (its caller bound by %s before)', async (_, before) => {
    await stopProxy();
    await startProxy('', 'single');
    await seed([{ caller: 'single', sessionKey: before, route: route('claude-a') }]);
    expect(await request()).toBe(502);
    const t = setup({ single: true });
    t.runners.set(A.sessionId, fakeRunner('ra'));
    t.a.registered(A, 'ra', 'claude', true);
    await t.up();
    expect(await request()).toBe(502); // before the gateway's welcome, on the binding it had
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    const [status] = await Promise.all([request(), t.a.delivered(A, undefined)]); // as it is bound again
    expect([status, await request()]).toEqual([502, 502]);
    t.a.onGateway({ t: 'model', sessionId: A.sessionId, model: { mode: 'refuse', reason: 'limit' } });
    await t.a.ready(A);
    expect(await request()).toBe(401); // what a refused one gets
    await stopProxy();
  }, 30_000);

  it("a found runner that says another session is its own never gets that session's credential: the proxy refuses the bind, and its binding stays", async () => {
    await seed([bound[0]]); // `ra` serves A
    const t = setup();
    t.runners.set(B.sessionId, fakeRunner('ra'));
    t.a.registered(B, 'ra', 'claude', true); // and says B
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.a.delivered(B, ownRoute);
    await vi.waitFor(() => expect(t.emit).toHaveBeenCalledWith('model.profile_refused', expect.objectContaining({ session_key: B.sessionId, data: { caller: 'ra', code: 'caller_in_use' } })), { timeout: 8000 });
    expect(await held('ra')).toEqual(asListed[0]);
    expect(t.out.filter((m) => m.t === 'model-bound')).toEqual([]);
  });

  it('a found runner that says it is a spare is not taken from its session when a session claims it; one the proxy has as a spare is', async () => {
    await seed([bound[1], { caller: 'sp9', sessionKey: 'spare/sp9', route: route('claude-a') }]); // `rb` serves B on its own route
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await expect(t.a.claim('rb', A, 'claude')).rejects.toThrow(/did not bind/); // the start goes cold, as on main
    expect(t.out.filter((m) => m.t === 'model-bound')).toEqual([]);
    expect(await held('rb')).toEqual(asListed[1]);
    await t.up();
    await t.a.claim('sp9', A, 'claude');
    expect(await held('sp9')).toMatchObject({ sessionKey: A.sessionId, profile: 'claude-a' });
  });

  it('a caller this host bound itself is taken back on the next hello, whatever name the proxy lists (a release lost with its connection)', async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.register(A.sessionId, 'ra');
    await seed([{ caller: 'ra', sessionKey: 'spare/ra', route: route('claude-a') }], ['ra']);
    await vi.waitFor(async () => expect(await held('ra')).toMatchObject({ sessionKey: A.sessionId }), { timeout: 8000 });
  });

  it('re-hello: a proxy that restarts empty gets every held bind again; while down the host advertises no profiles', async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.register('s6', 'r6');
    expect(t.deps.rehello).toHaveBeenCalledTimes(1);
    await stopProxy();
    await vi.waitFor(() => expect(t.a.up).toBe(false), { timeout: 8000 });
    expect(t.a.profiles()).toBeUndefined();
    expect(t.deps.rehello).toHaveBeenCalledTimes(2);
    expect(t.a.canSpare()).toBe(false);
    expect(t.a.downS()).toBeGreaterThanOrEqual(0);
    t.a.onGateway({ t: 'model-request', id: 'q1', profile: 'claude-a', vars: { token: 'x' }, method: 'GET', path: '/v1/models' });
    await vi.waitFor(() => expect(t.out).toContainEqual({ t: 'model-response', id: 'q1', error: 'proxy_unavailable' }), { timeout: 8000 });
    await startProxy();
    await t.up();
    expect(t.deps.rehello).toHaveBeenCalledTimes(3);
    await vi.waitFor(async () => expect(await held('r6')).toMatchObject({ sessionKey: 's6', profile: 'claude-a' }), { timeout: 8000 });
  }, 30_000);

  it("a published bot's session has its own route or a refusal, never the computer's default", async () => {
    const t = setup();
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    const bot = { sessionId: 'b1', owner: { dir: 'bot-b' } };
    expect(t.a.kind(bot, 'claude')).toBeUndefined(); // no spare on the default's credential
    expect(t.a.forRunner(bot, creds)?.model).toEqual({ refused: NO_MODEL_CREDENTIAL });
    for (const none of [undefined, { mode: 'default' as const }]) expect((await t.a.delivered(bot, none))?.model).toEqual({ refused: NO_MODEL_CREDENTIAL });
    const r = fakeRunner('rb1', 'claude');
    t.runners.set('b1', r);
    t.a.registered({ sessionId: 'b1', sandbox: { record: { person: 'bot-b' } } }, 'rb1', 'claude');
    await t.a.ready(bot);
    expect(await held('rb1')).toMatchObject({ sessionKey: 'b1', mode: 'refuse' });
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a', 'sk-2', 'another') })); // a new default is not its either
    t.a.onGateway({ t: 'model', sessionId: 'b1', model: route('claude-a', 'sk-bot', 'bot-key') });
    await t.a.ready(bot);
    expect(t.out.filter((m) => m.t === 'model-bound').at(-1)).toMatchObject({ mode: 'profile', key: 'bot-key' });
    t.a.onGateway({ t: 'model', sessionId: 'b1', model: { mode: 'default' } });
    await t.a.ready(bot);
    expect(await held('rb1')).toMatchObject({ mode: 'refuse' });
  }, 20_000);

  it("a published bot's runner found after a host restart keeps its own route's binding until that route arrives; one with none is refused", async () => {
    await seed([{ caller: 'rb2', sessionKey: 'b2', route: route('claude-a', 'sk-bot', 'bot-key') }]);
    const t = setup();
    const named = (sessionId: string) => ({ sessionId, owner: { dir: 'bot-b' } });
    // A found runner says whose it is by its record alone: it has no owner until a spec names one.
    for (const [s, id] of [['b2', 'rb2'], ['b3', 'rb3']] as const) t.runners.set(s, fakeRunner(id, 'claude')), t.a.registered({ sessionId: s, sandbox: { record: { person: 'bot-b' } } }, id, 'claude', true);
    await t.up();
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    await t.a.called(named('b2')); // a call of the session API with no delivery
    await t.a.delivered(named('b2'), undefined);
    await t.a.ready(named('b3'));
    expect(t.out.filter((m) => m.t === 'model-bound')).toEqual([{ t: 'model-bound', sessionId: 'b3', mode: 'refuse' }]);
    expect(await held('rb2')).toMatchObject({ mode: 'profile', key: 'bot-key' });
    await t.up();
    expect((await t.a.delivered(named('b2'), route('claude-a', 'sk-bot', 'bot-key')))?.model).toMatchObject({ profile: 'claude-a', key: 'bot-key' });
  }, 20_000);

  it('spares: bound as spare/<id> to models.claude, matched by kind, released and bound to the session when claimed', async () => {
    // No spare unit exists: a release lost with a replaced connection is made good on the next hello.
    const t = setup({ unitExists: vi.fn(async () => false) });
    await t.up();
    expect(t.a.canSpare()).toBe(false); // no models.claude yet
    t.a.onGateway(welcome({ claude: route('claude-a') }));
    expect(t.a.canSpare()).toBe(true);
    await t.a.spare('sp1');
    expect(await held('sp1')).toEqual({ caller: 'sp1', sessionKey: 'spare/sp1', mode: 'profile', profile: 'claude-a', key: 'claude-a-key' });
    expect(t.out.filter((m) => m.t === 'model-bound')).toEqual([]); // a spare is no session
    expect(t.a.forRunner({ sessionId: '' }, creds)?.model).toMatchObject({ harness: claudeKey });
    expect(t.a.kind({ sessionId: 's7' }, 'claude')).toBe(spareKind('claude', claudeKey));
    t.a.onGateway({ t: 'model', sessionId: 's8', model: route('claude-c') });
    expect(t.a.kind({ sessionId: 's8' }, 'claude')).not.toBe(t.a.kind({ sessionId: 's7' }, 'claude'));
    await t.up();
    await t.a.claim('sp1', { sessionId: 's7' }, 'claude');
    expect(await held('sp1')).toMatchObject({ sessionKey: 's7', profile: 'claude-a' });

    await t.up();
    t.a.onGateway(welcome({ claude: { mode: 'profile', profile: 'claude-a', vars: {}, key: 'k' } }));
    await expect(t.a.spare('sp2')).rejects.toThrow(/did not bind/);
    await vi.waitFor(async () => expect(await held('sp2')).toBeUndefined(), { timeout: 8000 });
  });
});
