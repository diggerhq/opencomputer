// The mode a thread continues in once its plan is approved over the API
// (prompts.ts, modeAfterPlan): one that did not ask before its plan does not ask after.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ANN_CTX, openLog, tempSession } from '../../api/testing.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

async function world() {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const t = T.fakeSession([]);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const api = new SessionApi(log, t.sess, { owner: OWNER, ownerSlackId: 'U1', suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const call = async (method: string, params: Record<string, unknown>) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, ANN_CTX);
    await t.settle();
    return p;
  };
  const of = (type: string) => log.journal.read(0, 10_000).filter((e) => e.type === type);
  return { T, t, call, of, log, tmp };
}

describe('approving a plan', () => {
  it.each([
    ['bypassPermissions', 'allow', 'bypassPermissions'],
    ['bypassPermissions', 'always', 'bypassPermissions'], // an older client's first button
    ['default', 'always', 'acceptEdits'],
    ['default', 'allow', 'default'],
  ] as const)('a plan asked for in %s and answered %s continues in %s', async (before, decision, after) => {
    const w = await world();
    await w.t.sess.setMode(before);
    await w.t.sess.setMode('plan');
    await w.call('turns.send', { input: 'plan it' });
    await w.t.feed(w.T.first(), ...w.T.tool('tu_1', 'ExitPlanMode', { plan: '1. ship' }));
    w.t.gate('ExitPlanMode', { plan: '1. ship' }, 'tu_1', 'plan');
    await w.t.settle();
    const ask = (w.of('ask.opened')[0].data as { ask: { id: string; approval: { alwaysAllows: string | null } } }).ask;
    expect(ask.approval.alwaysAllows).toBe(before === 'bypassPermissions' ? null : 'acceptEdits');
    expect((await w.call('asks.answer', { askId: ask.id, answer: { decision } })).error).toBeUndefined();
    expect(w.t.sess.info.mode).toBe(after);
    // The log says so at once, with who allowed it.
    expect(w.of('session.updated').at(-1)).toMatchObject({ actor: { id: ANN_CTX.actor.id }, data: { changes: { mode: { from: 'plan', to: after } } } });
  });
});

describe('settings in the session log', () => {
  it('keeps a running turn and the other settings across a PATCH and an automatic model step-down', async () => {
    const w = await world();
    const { runnerModelAccess } = await import('../model-access.js');
    const access = runnerModelAccess({
      env: {}, cacheTtl: { explicit: undefined, preset: {} },
      hooks: { session: () => w.t.sess, harness: () => 'claude', out: () => {}, downgraded: () => {} },
    });
    expect(access.apply({
      profile: 'test', key: 'TEST', placeholder: 'ph', endpoint: { unixSocket: '/tmp/fake.sock' },
      harness: { tokenEnv: 'ANTHROPIC_API_KEY', downgradeOnModelRefusal: true },
    })).toBe('set');
    await w.call('turns.send', { input: 'check it' });
    await w.t.feed(w.T.first());
    const id = w.of('turn.started')[0].turnId;
    expect((await w.call('sessions.update', { mode: 'plan', speed: 'standard' })).error).toBeUndefined();
    expect(w.of('session.updated').slice(-2)).toMatchObject([
      { actor: { id: ANN_CTX.actor.id }, data: { changes: { mode: { to: 'plan' } } } },
      { actor: { id: ANN_CTX.actor.id }, data: { changes: { speed: { to: 'standard' } } } },
    ]);
    const step = access.event({ t: 'error', kind: 'model', code: 'model_not_found', message: 'refused' });
    await w.t.settle();
    await step;
    expect(w.of('session.updated').at(-1)).toMatchObject({
      turnId: null, actor: null, data: { changes: { model: { from: 'claude-opus-5-5', to: 'claude-sonnet-5-5' } } },
    });
    expect(w.log.fold.session()).toMatchObject({ activeTurnId: id, settings: { model: 'claude-sonnet-5-5', mode: 'plan', speed: 'standard' } });
    await w.t.feed(...w.T.text('0', 'ok'), w.T.done());
    expect(w.of('turn.completed')[0].turnId).toBe(id);
  });

  it('does not publish or save a mode the running harness refused', async () => {
    const w = await world();
    const { Effect } = await import('effect');
    vi.spyOn(w.t.sess.ensureHarness(), 'setMode').mockReturnValue(Effect.fail(new Error('unsupported')));
    await expect(w.t.sess.setMode('plan', 'U2')).rejects.toThrow('unsupported');
    expect(w.t.sess.info.mode).toBe('default');
    expect(w.log.fold.session().settings.mode).toBe('default');
  });

  it('retries a failed journal write with its original actor before another change', async () => {
    const w = await world();
    w.t.sess.persist();
    vi.spyOn(w.log, 'append').mockImplementationOnce(() => { throw new Error('disk full'); });
    await w.t.sess.setMode('plan', 'U2');
    await w.t.sess.setMode('default', 'U1');
    expect(w.of('session.updated').slice(-2)).toMatchObject([
      { actor: { id: 'U2' }, data: { changes: { mode: { from: 'default', to: 'plan' } } } },
      { actor: { id: 'usr_ann' }, data: { changes: { mode: { from: 'plan', to: 'default' } } } },
    ]);
  });

  it('recovers the latest value and actor per field across a prolonged outage', async () => {
    const { SettingsLog } = await import('./settings-log.js');
    let state = { model: 'a', mode: 'default', effort: null, speed: null };
    const write = vi.fn(() => 0);
    const settings = new SettingsLog(state, () => state, write);
    for (const model of ['b', 'c', 'd', 'e', 'f']) {
      state = { ...state, model };
      settings.sync({ ...ANN_CTX.actor, id: model, name: model });
    }
    write.mockClear().mockReturnValue(1);
    settings.sync(null);
    expect(write).toHaveBeenCalledExactlyOnceWith({ model: { from: 'a', to: 'f' } }, expect.objectContaining({ id: 'f' }));
  });

  it('backfills once without a person, including after the journal changes hands', async () => {
    const w = await world();
    await w.t.sess.setMode('plan', 'U2');
    expect(w.of('session.updated')).toMatchObject([
      { actor: null, data: { changes: { model: { from: null, to: 'claude-opus-5-5' } } } },
      { actor: { id: 'U2' }, data: { changes: { mode: { to: 'plan' } } } },
    ]);
    await expect(openLog(w.tmp.file, w.tmp.sessionId)).rejects.toMatchObject({ code: 'locked' });
    await w.log.release();
    const log = await openLog(w.tmp.file, w.tmp.sessionId);
    cleanups.unshift(() => log.release());
    const { SessionApi } = await import('./api.js');
    new SessionApi(log, w.t.sess, { owner: OWNER, ownerSlackId: 'U1', suspend: () => {} });
    w.t.sess.persist();
    expect(log.lastSeq).toBe(2);
  });

  it('filters the model and actor display text without changing the actor id', async () => {
    const w = await world();
    const hidden = '<system-reminder>private</system-reminder>';
    w.t.sess.info.model = 'model' + hidden;
    w.t.sess.persist({ id: 'usr_1', via: 'api', name: 'A' + hidden, client: 'c' + hidden });
    expect(w.of('session.updated').at(-1)).toMatchObject({
      actor: { id: 'usr_1', name: 'A', client: 'c' }, data: { changes: { model: { to: 'model' } } },
    });
  });
});
