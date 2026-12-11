// A message the runner may not run (work 157): with no model route (model-access.ts's refusal), an API or web turn
// fails with the reason, `model_unavailable`, instead of starting the harness with no credential; a Slack message is
// answered with the same reason (main.ts). A turn the provider refuses for credits fails with what to do, not the
// provider's raw error.

import { afterEach, expect, it, vi } from 'vitest';
import { ANN_CTX, assertEvent, openLog, tempSession } from '../../api/testing.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const REASON = 'Your organization is on the free plan: connect your Claude or ChatGPT plan.';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

it('a turn whose model route is refused fails with the reason and never starts the harness; it runs once the route clears', async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-12-04T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  let refusal: string | undefined = REASON;
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {}, refusal: () => refusal });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const send = async (input: string) => {
    const p = api.call('turns.send', { sessionId: tmp.sessionId, input }, ANN_CTX);
    await t.settle();
    const out = await p;
    expect(out.error).toBeUndefined();
    // biome-ignore lint/suspicious/noExplicitAny: results are read loosely in tests
    return out.result as Record<string, any>;
  };
  const harness = () => rec.filter((r) => (r as { harness?: string }).harness);

  const a = await send('hello');
  expect(a.delivery).toBe('started');
  expect(a.turn).toMatchObject({ status: 'failed', input: 'hello', error: { code: 'model_unavailable', message: REASON } });
  expect(log.journal.read(0, 10_000).filter((e) => e.type === 'turn.failed').map((e) => e.data)).toEqual([{ error: { code: 'model_unavailable', message: REASON } }]);
  expect(harness()).toEqual([]);
  expect(log.fold.status).toBe('idle');

  refusal = undefined;
  const b = await send('again');
  expect(b.turn.status).toBe('running');
  expect(harness().filter((r) => (r as { harness: string }).harness === 'send')).toHaveLength(1);
  for (const e of log.journal.read(0, 10_000)) assertEvent(e);
});

it('a turn the provider refuses for credits fails with what to do instead of completing with no reply', async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-12-04T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const t = T.fakeSession([]);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const p = api.call('turns.send', { sessionId: tmp.sessionId, input: 'hi' }, ANN_CTX);
  await t.settle();
  expect((await p).error).toBeUndefined();
  await t.feed({ t: 'message' }, { t: 'limit', kind: 'credits' }, T.done(0));
  const events = log.journal.read(0, 10_000);
  expect(events.filter((e) => e.type === 'turn.completed')).toEqual([]);
  expect(events.filter((e) => e.type === 'turn.failed').map((e) => e.data)).toEqual([
    { error: { code: 'model_rejected', message: expect.stringContaining('Connect your Claude or ChatGPT account under Connections') } },
  ]);
  for (const e of events) assertEvent(e);
});
