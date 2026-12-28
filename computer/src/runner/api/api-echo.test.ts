// SessionApi over a real Session: a message from the web is shown in the Slack
// thread beside its turn. The turn does not wait; what the session posts does.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { openLog, tempSession } from '../../api/testing.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const BOB = { actor: { id: 'usr_bob', name: 'Bob', via: 'api' as const, client: 'test/1' }, member: 'usr_bob' };
const OWNER = { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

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
  const api = new SessionApi(log, t.sess, { owner: OWNER, ownerSlackId: 'U1', suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const call = async (method: string, params: Record<string, unknown>, ctx: Parameters<typeof api.call>[2]) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, ctx);
    await t.settle();
    return p;
  };
  const sends = () => rec.filter((r) => (r as { harness?: string }).harness === 'send');
  return { T, t, call, sends };
}

const result = (o: { error?: unknown }) => expect(o.error).toBeUndefined();

describe('a web message shown in Slack', () => {
  it('a turn from the web does not wait for its message to show in Slack; what the turn posts goes below it, two messages in order', async () => {
    const w = await world();
    const slackCall = w.t.sess.thread.client;
    const calls: string[] = [];
    const held: (() => void)[] = [];
    const node = (names: string[]): unknown =>
      new Proxy(() => {}, {
        get: (_, k) => (k === 'then' ? undefined : node([...names, String(k)])),
        apply: async (_, __, [args]) => {
          const method = names.join('.');
          if (/^chat\.(postMessage|startStream)$/.test(method)) calls.push(`${method} ${args.text ?? ''}`.trim());
          if (method === 'agents.sessions.setStatus') calls.push(`status ${args.status}`);
          if (method === 'chat.postMessage' && /from the API/.test(args.text)) await new Promise<void>((r) => held.push(r));
          return names.reduce<any>((o, k) => o[k], slackCall)(args); // biome-ignore lint/suspicious/noExplicitAny: a method by its path
        },
      });
    w.t.sess.thread.client = node([]) as typeof slackCall;
    result(await w.call('turns.send', { input: 'one' }, BOB));
    result(await w.call('turns.send', { input: 'two', ifBusy: 'steer' }, BOB));
    await w.t.feed(w.T.first(), ...w.T.text('0', 'an answer'));
    void w.t.sess.say('a note');
    await w.t.settle();
    // Both reached the agent with Slack still holding the first echo, and nothing else was posted.
    expect(w.sends()).toHaveLength(2);
    expect(calls.filter((c) => !c.startsWith('status'))).toEqual(['chat.postMessage *Bob* from the API:\n> one']);
    held.shift()!();
    await w.t.settle();
    // The second only after the first; the turn's own message was free to open once its echo was in.
    expect(calls.filter((c) => !c.startsWith('status'))[1]).toBe('chat.postMessage *Bob* from the API:\n> two');
    expect(calls).not.toContain('chat.postMessage a note');
    held.shift()!();
    await w.t.settle();
    const posts = calls.filter((c) => !c.startsWith('status'));
    expect(posts.slice(2)).toEqual(expect.arrayContaining(['chat.postMessage a note', 'chat.startStream']));
    // Posting may clear the thread's status: the running turn's is set again after each.
    expect(calls.slice(calls.indexOf(posts[1]!) + 1)).toContain('status processing');
  });

  it('an echo Slack never answers holds what the session posts for five seconds, no longer', async () => {
    const w = await world();
    const slackCall = w.t.sess.thread.client;
    const posts: string[] = [];
    const node = (names: string[]): unknown =>
      new Proxy(() => {}, {
        get: (_, k) => (k === 'then' ? undefined : node([...names, String(k)])),
        apply: (_, __, [args]) => {
          if (names.join('.') !== 'chat.postMessage') return names.reduce<any>((o, k) => o[k], slackCall)(args); // biome-ignore lint/suspicious/noExplicitAny: a method by its path
          posts.push(args.text);
          return /from the API/.test(args.text) ? new Promise(() => {}) : slackCall.chat.postMessage(args);
        },
      });
    w.t.sess.thread.client = node([]) as typeof slackCall;
    result(await w.call('turns.send', { input: 'one' }, BOB));
    void w.t.sess.say('a note');
    await w.t.settle(3000);
    expect(posts).toEqual(['*Bob* from the API:\n> one']);
    await w.t.settle(2000);
    expect(posts).toEqual(['*Bob* from the API:\n> one', 'a note']);
    // And nothing waits from there on, the echo still out.
    void w.t.sess.say('another');
    await w.t.settle(100);
    expect(posts.at(-1)).toBe('another');
  });
});
