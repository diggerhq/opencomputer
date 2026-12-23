// SessionApi with the `api` frame's surface fields (design 022 3.1): the turn's
// `surfaceId` is copied onto every `message.received` it writes, whichever way
// the message goes in (started, queued, steered, interrupting, through Slack),
// and is null when the frame names none; the latest set is kept for the agent.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertEvent, openLog, tempSession } from '../../api/testing.js';
import type { ApiSurface, JournalEvent } from '../../protocol.js';
import type { SentFrom } from './tap.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const BOB = { actor: { id: 'usr_bob', name: 'Bob', via: 'api' as const, client: 'test/1' }, member: 'usr_bob' };
const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };
const APP = 'sf_aaaaaaaaaaaaaaaa';
const API = 'sf_bbbbbbbbbbbbbbbb';
const SLACK = 'sf_cccccccccccccccc';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
});

/** `before` fills the journal; the API then resumes, as a runner that attached after another queued turns. */
async function world(before?: (log: Awaited<ReturnType<typeof openLog>>) => void) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const t = T.fakeSession([]);
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  before?.(log);
  // What each message into the harness was sent with.
  const froms: (SentFrom | undefined)[] = [];
  const send = t.sess.send.bind(t.sess);
  t.sess.send = (...a: Parameters<typeof send>) => (froms.push(a[4]), send(...a));
  // The runner's Slack handling, as main.ts hands a Slack message to the session with the `from` it was given.
  const slack = async (text: string, m: { userId: string }, from: SentFrom) => t.sess.send(text, m.userId, [], undefined, from);
  const api = new SessionApi(log, t.sess, { owner: OWNER, slack, suspend: () => {} });
  if (before) api.resume();
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup()));
  const call = async (method: string, params: Record<string, unknown>, ctx: Parameters<typeof api.call>[2]) => {
    const p = api.call(method, { sessionId: tmp.sessionId, ...params }, ctx);
    await t.settle();
    return p;
  };
  const received = () => (log.journal.read(0, 10_000) as JournalEvent[]).filter((e) => e.type === 'message.received');
  return { T, t, api, log, call, received, froms };
}

const ok = (o: { result?: unknown; error?: unknown }) => {
  expect(o.error).toBeUndefined();
  return o.result as { delivery: string };
};

describe("SessionApi with the frame's surface", () => {
  it('copies the frame’s surfaceId onto message.received on every path, and writes null when the frame names none', async () => {
    const w = await world();
    expect(ok(await w.call('turns.send', { input: 'one' }, { ...BOB, surfaceId: APP })).delivery).toBe('started');
    await w.t.feed(w.T.first(), ...w.T.text('0', 'working'));
    expect(ok(await w.call('turns.send', { input: 'two', ifBusy: 'queue' }, { ...BOB, surfaceId: API })).delivery).toBe('queued');
    expect(ok(await w.call('turns.send', { input: 'three', ifBusy: 'steer' }, { ...BOB, surfaceId: APP })).delivery).toBe('steered');
    expect(ok(await w.call('turns.send', { input: 'four', ifBusy: 'interrupt' }, { ...BOB, surfaceId: API })).delivery).toBe('started');
    expect(ok(await w.call('turns.send', { input: 'five', ifBusy: 'queue' }, BOB)).delivery).toBe('queued');
    const got = w.received().map((e) => [(e.data as { input: string }).input, (e.data as { surfaceId: unknown }).surfaceId]);
    // `two` was queued, then withdrawn by the interrupt; its event stands as recorded.
    expect(got).toEqual([['one', APP], ['two', API], ['three', APP], ['four', API], ['five', null]]);
    for (const e of w.received()) assertEvent(e);
  });

  it('a compaction asked over the API is recorded as a message from the caller’s surface', async () => {
    const w = await world();
    ok(await w.call('sessions.compact', {}, { ...BOB, surfaceId: APP }));
    expect(w.received().map((e) => e.data)).toMatchObject([{ input: '/compact', surfaceId: APP }]);
  });

  it('a Slack message carries the surface id the frame gave it through the runner’s Slack handling', async () => {
    const w = await world();
    const ctx = { actor: { id: 'usr_ann', name: 'Ann', via: 'slack' as const, client: null }, member: 'usr_ann', surfaceId: SLACK };
    expect(ok(await w.call('turns.send', { input: 'from slack', turnId: 'tn_0000000000s1', slack: { userId: 'U_ANN', ts: '1.2' } }, ctx)).delivery).toBe('started');
    expect(w.received().map((e) => e.data)).toMatchObject([{ input: 'from slack', surfaceId: SLACK }]);
    for (const e of w.received()) assertEvent(e);
  });

  it('keeps the latest set a frame carried; a frame without one leaves it as it was', async () => {
    const w = await world();
    expect(w.api.surfaces).toBeUndefined();
    const app: ApiSurface = { id: APP, kind: 'app', link: { slack: null, client: null }, since: '2026-11-30T00:00:00Z' };
    const slack: ApiSurface = { id: SLACK, kind: 'slack', link: { slack: { team: 'T1', channel: 'C1', ts: '1.1' }, client: null }, since: '2026-11-30T00:00:00Z' };
    await w.call('turns.send', { input: 'one' }, { ...BOB, surfaces: [app] });
    expect(w.api.surfaces).toEqual([app]);
    await w.call('sessions.get', {}, BOB);
    expect(w.api.surfaces).toEqual([app]);
    await w.call('sessions.get', {}, { ...BOB, surfaces: [slack, app] });
    expect(w.api.surfaces).toEqual([slack, app]);
  });

  it('a queued turn resumed by the next runner is started with the surface its message.received recorded', async () => {
    const ANN = { id: 'usr_ann', name: 'Ann', via: 'app' as const, client: null };
    const w = await world((log) => {
      log.append('message.received', { input: 'later', ifBusy: 'queue', delivery: 'queued', interruptedTurnIds: [], declinedAskIds: [], surfaceId: APP }, { turnId: 'tn_0000000000q1', actor: ANN });
      log.append('turn.queued', { position: 1, trigger: 'message', subagentId: null }, { turnId: 'tn_0000000000q1', actor: ANN });
    });
    await w.t.settle();
    expect(w.froms).toMatchObject([{ turnId: 'tn_0000000000q1', surfaceId: APP }]);
  });
});
