// post_card over the API tap (design 022 5.2): a card is recorded as
// `card.posted` before its call completes, drawn from the log in a session
// with no Slack thread, carries the subagent its call came from, and a retried
// call posts nothing new, also after a restart. slack-golden.test.ts holds the
// Slack side; post-card.test.ts the sender alone.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertEvent, openLog, tempSession } from '../../api/testing.js';
import type { JournalEvent } from '../../protocol.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const CARD = {
  root: 'c',
  elements: {
    c: { type: 'Card', props: { title: 'Deploys' }, children: ['f'] },
    f: { type: 'Fields', props: {}, children: ['f1'] },
    f1: { type: 'Field', props: { label: 'Env', value: 'prod' }, children: [] },
  },
};

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

/** A session over the API tap with no Slack thread. `before` fills the journal first, as a runner before a restart. */
async function world(before?: (log: Awaited<ReturnType<typeof openLog>>) => void) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec, { slack: false });
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  before?.(log);
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  if (before) api.resume();
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const events = (): JournalEvent[] => log.journal.read(0, 10_000);
  const cards = () => events().filter((e) => e.type === 'card.posted');
  /** The harness calls post_card: its `tool` record, then the handler. */
  const post = async (callId: string, parent?: string) => {
    await t.feed(...T.tool(callId, 'mcp__calvin__post_card', { spec: CARD }, parent));
    return t.sess.postCard(CARD, callId);
  };
  return { T, t, rec, events, cards, post };
}

describe('post_card over the API', () => {
  it('a session without Slack records the card and answers "App: shown"', async () => {
    const w = await world();
    await w.t.send('how are deploys');
    await w.t.feed(w.T.first());
    expect(await w.post('tu_1')).toEqual({ ok: true, text: 'Posted the card. App: shown.' });
    await w.t.feed(w.T.result('tu_1', 'Posted the card. App: shown.'), w.T.done());
    const [e] = w.cards();
    assertEvent(e);
    const turn = w.events().find((x) => x.type === 'turn.started')!;
    expect(e.turnId).toBe(turn.turnId);
    expect(e.data).toEqual({ card: { id: expect.stringMatching(/^cd_/), catalog: expect.any(String), spec: CARD, fallback: expect.stringContaining('Deploys'), callId: 'tu_1', subagentId: null } });
    const completed = w.events().find((x) => x.type === 'tool.completed')!;
    expect(e.seq).toBeLessThan(completed.seq);
    expect(w.rec.filter((r) => 'slack' in (r as object))).toEqual([]);
  });

  it('a retried call posts nothing new', async () => {
    const w = await world();
    await w.t.send('how are deploys');
    await w.t.feed(w.T.first());
    await w.post('tu_1');
    expect((await w.t.sess.postCard(CARD, 'tu_1')).text).toMatch(/already posted the card \(cd_\w+\); nothing new/);
    expect(w.cards()).toHaveLength(1);
  });

  it('a retried call finds its card in the log after a restart', async () => {
    const card = { id: 'cd_0123456789abcdef', catalog: '2026-11-30', spec: CARD, fallback: 'Deploys', callId: 'tu_7', subagentId: null };
    const w = await world((log) => {
      log.append('turn.started', { model: null, effort: null, mode: 'default', trigger: 'message', subagentId: null }, { turnId: 'tn_000000000001' });
      log.append('card.posted', { card }, { turnId: 'tn_000000000001' });
    });
    expect(await w.t.sess.postCard(CARD, 'tu_7')).toEqual({ ok: true, text: 'This call already posted the card (cd_0123456789abcdef); nothing new was posted. App: shown.' });
    expect(w.cards()).toHaveLength(1);
  });

  it("a card from a subagent's call carries its subagent", async () => {
    const w = await world();
    await w.t.send('check deploys');
    await w.t.feed(w.T.first(), ...w.T.tool('tu_3', 'Task', { description: 'check', prompt: 'go', subagent_type: 'general' }));
    await w.t.feed({ t: 'task', id: 'tk_1', state: 'started', title: 'check', agentType: 'general' });
    await w.post('tu_4', 'tu_3');
    const sub = w.events().find((x) => x.type === 'subagent.started')!;
    const [e] = w.cards();
    expect((e.data as { card: { subagentId: string } }).card.subagentId).toBe((sub.data as { subagent: { id: string } }).subagent.id);
  });
});
