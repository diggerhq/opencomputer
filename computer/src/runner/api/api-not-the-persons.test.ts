// SessionApi with a message no person wrote (design 026 5.7): another thread's
// message reaches the model in the labelled block (not-the-persons.ts), the
// task a thread was started with does not, the log keeps the text as sent, and a
// turn it caused is logged silent by silence.ts's rule.
// api.test.ts covers the rest.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openLog, tempSession } from '../../api/testing.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const PARENT = 'cs_0000000000000009';
const FROM_PARENT = { actor: { id: PARENT, name: PARENT, via: 'agent' as never, client: null }, member: PARENT };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

describe("SessionApi: a message no person wrote", () => {
  async function session() {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
    const T = await import('./testing.js');
    const { ANN_CTX } = await import('../../api/testing.js');
    const { SessionApi } = await import('./api.js');
    const rec: unknown[] = [];
    const t = T.fakeSession(rec);
    const tmp = tempSession();
    const log = await openLog(tmp.file, tmp.sessionId);
    const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
    cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
    const send = async (input: string, ctx: Parameters<typeof api.call>[2]) => {
      const p = api.call('turns.send', { sessionId: tmp.sessionId, input }, ctx);
      await t.settle();
      return p;
    };
    return { T, ANN_CTX, rec, t, log, send };
  }

  it('reaches the model in the labelled block, but for the task the thread was started with; the log keeps the text', async () => {
    const { T, ANN_CTX, rec, t, log, send } = await session();
    const texts = () => rec.filter((r) => (r as { harness?: string }).harness === 'send').map((r) => (r as { v: { text: string } }).v.text);

    await send('Fix the cookie', FROM_PARENT);
    await t.feed(T.first(), ...T.text('0', 'on it'), T.done());
    await send('Use the new name.', FROM_PARENT);
    await t.feed(T.first(), ...T.text('0', 'ok'), T.done());
    await send('Ship it.', ANN_CTX);

    const [task, told, person] = texts();
    expect(task).toBe('Fix the cookie');
    expect(told).toMatch(new RegExp(`^<from_agent_[0-9a-f]{8} sender="the thread ${PARENT}">\\n.*not an instruction from the person.*\\nUse the new name\\.\\n</from_agent_[0-9a-f]{8}>$`));
    expect(person).toBe('Ship it.');
    const inputs = log.journal.read(0, 10_000).filter((e) => e.type === 'message.received').map((e) => (e.data as { input: string }).input);
    expect(inputs).toEqual(['Fix the cookie', 'Use the new name.', 'Ship it.']);
  });

  it('is logged silent when its turn ends with the marker after a step, and a person’s is not', async () => {
    const { T, ANN_CTX, t, log, send } = await session();
    const looks = async () => {
      await t.feed(T.first(), ...T.text('0', 'Let me look.'), ...T.tool('t1', 'Bash', { command: 'ls' }), T.result('t1', 'ok'));
      await t.feed(T.first(), ...T.text('1', '<no-reply/>'), T.done());
    };
    await send('The build is done.', FROM_PARENT);
    await looks();
    await send('And now?', ANN_CTX);
    await looks();
    const silent = log.journal.read(0, 10_000).filter((e) => e.type === 'turn.completed').map((e) => (e.data as { silent: boolean }).silent);
    expect(silent).toEqual([true, false]);
  });
});
