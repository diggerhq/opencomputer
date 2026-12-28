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

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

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
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const call = async (method: string, params: Record<string, unknown>) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, ANN_CTX);
    await t.settle();
    return p;
  };
  const of = (type: string) => log.journal.read(0, 10_000).filter((e) => e.type === type);
  return { T, t, call, of };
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
