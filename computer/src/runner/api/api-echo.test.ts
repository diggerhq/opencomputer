// SessionApi's echo (work 118): a person's message from outside Slack is posted into the Slack thread; an agent's
// or the platform's (a `<platform-notice>` to the agent) is not.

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
const BOB = { actor: { id: 'usr_bob', name: 'Bob', via: 'api' as const, client: 'test/1' }, member: 'usr_bob' };
const PLATFORM = { actor: { id: 'platform', name: 'platform', via: 'agent', client: 'test/1' }, member: 'platform' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

async function world() {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const send = async (input: string, ctx: Parameters<typeof api.call>[2] = ANN_CTX) => {
    const p = api.call('turns.send', { sessionId: tmp.sessionId, input, ifBusy: 'steer' }, ctx);
    await t.settle();
    expect((await p).error).toBeUndefined();
  };
  const posted = () => rec.filter((r) => (r as { slack?: string }).slack === 'chat.postMessage').map((r) => JSON.stringify(r));
  return { send, posted };
}

describe('SessionApi echo', () => {
  it("a person's message from outside Slack is echoed into the thread; the platform's notice to the agent is not", async () => {
    const w = await world();
    await w.send('hello from Bob', BOB);
    expect(w.posted().some((p) => p.includes('hello from Bob'))).toBe(true);
    await w.send('<platform-notice>\nclosed a need\n</platform-notice>', PLATFORM as never);
    expect(w.posted().some((p) => p.includes('closed a need'))).toBe(false);
  });
});
