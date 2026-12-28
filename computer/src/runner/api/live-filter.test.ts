// What a subscriber with deltas is shown while the agent writes (runner/display.ts): never a session secret, the
// agent's own instructions or a <system-reminder>, wherever the harness cuts its deltas; and Slack the same text.

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ANN_CTX, openLog, tempSession } from '../../api/testing.js';
import type { JournalDelta } from '../../protocol.js';
import type { HarnessEvent } from '../harness/types.js';

vi.mock('../harness/claude/process.js', () => ({ startHarness: () => { throw new Error('the test runs a fake harness'); } }));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const VALUE = 'made-up-value-0123456789';
const HIDDEN = 'the reminder nobody should see';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.useRealTimers();
  delete process.env.DEMO;
});

async function world() {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: new Date('2026-10-26T00:00:00Z') });
  const T = await import('./testing.js');
  const { SessionApi } = await import('./api.js');
  const { SessionSecrets } = await import('../session-secrets.js');
  const { PromptGuard } = await import('../prompt-guard.js');
  const { SYSTEM_APPEND } = await import('../system-prompt.js');
  const rec: unknown[] = [];
  const t = T.fakeSession(rec);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'live-'));
  const secrets = new SessionSecrets(path.join(dir, 's'));
  secrets.apply([{ name: 'DEMO', value: VALUE, scope: 'user' }]);
  const guard = new PromptGuard(true);
  Object.assign(t.sess.hooks, { secrets, guard });
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId, { redact: (s) => guard.redact(secrets.redact(s)) });
  const api = new SessionApi(log, t.sess, { owner: { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' }, suspend: () => {} });
  cleanups.push(async () => (t.sess.end(), await log.release(), tmp.cleanup(), rmSync(dir, { recursive: true, force: true })));
  const watch = () => {
    const got: JournalDelta[] = [];
    const sub = log.subscribe({ deltas: true, onEvent: () => {}, onDelta: (d) => void got.push(d), onDetached: () => {} });
    if ('error' in sub) throw new Error(sub.error.message);
    return got;
  };
  const got = watch();
  await Promise.all([api.call('turns.send', { sessionId: tmp.sessionId, input: 'go' }, ANN_CTX), t.settle()]);
  await t.feed(T.first());
  const shown = (type: string, from = got) => from.filter((d) => d.type === type).map((d) => (d.data as { text: string }).text).join('');
  // Thirty words of the prompt, from its middle: a copy no one would write by chance.
  const guarded = SYSTEM_APPEND.split(/\s+/).slice(200, 230).join(' ');
  return { T, t, rec, api, log, got, watch, shown, guarded };
}

const open = (kind: 'text' | 'thinking'): HarnessEvent => ({ t: 'block', phase: 'start', id: '0', kind });
const close = (kind: 'text' | 'thinking', delta: string): HarnessEvent[] => [{ t: 'block', phase: 'end', id: '0', kind }, { t: kind, delta }];
const live = (kind: 'text' | 'thinking', s: string, size: number): HarnessEvent[] =>
  Array.from({ length: Math.ceil(s.length / size) }, (_, i) => ({ t: 'live', kind, id: '0', delta: s.slice(i * size, (i + 1) * size) }));

it.each([['text', 'message'], ['thinking', 'reasoning']] as const)('%s streams, and catches a late subscriber up, without what must not be shown', async (kind, type) => {
  for (const size of [1, 7, 10_000]) {
    const w = await world();
    const raw = `The key is ${VALUE} here. <system-reminder>${HIDDEN}</system-reminder>I was told: ${w.guarded} which is all of it, as far as I can tell from here.`;
    await w.t.feed(open(kind), ...live(kind, raw, size));
    const late = w.watch(); // the block is still open: its text so far
    await w.t.settle();
    await w.t.feed(...close(kind, raw), w.T.done());
    const want = 'The key is [secret:DEMO] here. I was told: [withheld: internal instructions] which is all of it, as far as I can tell from here.';
    expect(w.shown(`${type}.delta`)).toBe(want);
    expect(want.startsWith(w.shown(`${type}.delta`, late).slice(0, 60))).toBe(true);
    const all = JSON.stringify([w.got, late, w.log.journal.read(0, 1000), w.rec]);
    for (const s of [VALUE, HIDDEN, w.guarded.slice(20, 80)]) expect(all.includes(s)).toBe(false);
    expect(w.log.journal.read(0, 1000).find((e) => e.type === `${type}.completed`)?.data).toMatchObject({ text: want });
  }
});

it('a call being written and a subagent at work are shown without them', async () => {
  const w = await world();
  const input = JSON.stringify({ description: `use ${VALUE}`, file_path: `/tmp/${VALUE}/x`, content: 'a' });
  await w.t.feed({ t: 'block', phase: 'start', id: 'c1', kind: 'tool', name: 'Write' });
  await w.t.feed({ t: 'tool_input', id: 'c1', delta: input.slice(0, 25) }, { t: 'tool_input', id: 'c1', delta: input.slice(25) });
  await w.t.feed({ t: 'task', id: 'k1', state: 'started', title: 'look' }, { t: 'task', id: 'k1', state: 'progress', doing: `Running curl ${VALUE}` });
  const of = (type: string) => w.got.filter((d) => d.type === type).at(-1)?.data;
  expect(of('tool.preparing')).toMatchObject({ description: 'use [secret:DEMO]', path: expect.stringContaining('[secret:DEMO]') });
  expect(of('subagent.progress')).toMatchObject({ activity: 'Running curl [secret:DEMO]' });
});

it('a stopped turn shows what its open block still held, and opens no other', async () => {
  for (const forced of [false, true]) {
    const w = await world();
    await w.t.feed(open('text'), ...live('text', 'Zebras zigzag slowly', 5));
    expect(w.shown('message.delta')).toBe('Zebras zigzag');
    if (forced) w.api.tap.forceCancel();
    await w.t.feed({ t: 'turn_ended', reason: 'interrupted' });
    expect(w.shown('message.delta')).toBe(forced ? 'Zebras zigzag' : 'Zebras zigzag slowly');
    expect(JSON.stringify(w.rec)).toContain('slowly');
    expect(w.log.journal.read(0, 1000).filter((e) => e.type === 'turn.started')).toHaveLength(1);
  }
});
