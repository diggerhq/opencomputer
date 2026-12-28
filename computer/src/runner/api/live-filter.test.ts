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
  const api = new SessionApi(log, t.sess, { owner: { id: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' }, ownerSlackId: 'U1', suspend: () => {} });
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

it('a call being written is shown without them', async () => {
  const w = await world();
  const input = JSON.stringify({ description: `use ${VALUE}`, file_path: `/tmp/${VALUE}/x`, content: 'a' });
  await w.t.feed({ t: 'block', phase: 'start', id: 'c1', kind: 'tool', name: `Write-${VALUE}` });
  await w.t.feed({ t: 'tool_input', id: 'c1', delta: input.slice(0, 25) }, { t: 'tool_input', id: 'c1', delta: input.slice(25) });
  expect(w.got.filter((d) => d.type === 'tool.preparing').at(-1)?.data).toMatchObject({ toolName: 'Write-[secret:DEMO]', description: 'use [secret:DEMO]', path: expect.stringContaining('[secret:DEMO]') });
});

it('a subagent at work is shown without them', async () => {
  const w = await world();
  await w.t.feed({ t: 'task', id: 'k1', state: 'started', title: 'look' }, { t: 'task', id: 'k1', state: 'progress', doing: `Running curl ${VALUE}` });
  expect(w.got.filter((d) => d.type === 'subagent.progress').at(-1)?.data).toMatchObject({ activity: 'Running curl [secret:DEMO]' });
});

it('a call whose title is cut through a value shows none of it, in the log or in Slack', async () => {
  const w = await world();
  // The title keeps the command's first 70 characters: the cut falls inside the value.
  await w.t.feed({ t: 'tool', id: 'c1', name: 'Bash', input: { command: `curl -sS https://example.invalid -H "Authorization: Bearer ${VALUE}"` } }, w.T.done());
  const all = JSON.stringify([w.got, w.log.journal.read(0, 1000), w.rec]);
  expect(all).toContain('Bearer [secret:DEMO]');
  for (let n = 4; n <= VALUE.length; n++) expect(all.includes(`Bearer ${VALUE.slice(0, n)}`)).toBe(false);
});

it('a call\'s output cut through a value shows none of it, in the log or in Slack', async () => {
  const { TOOL_JSON_MAX } = await import('./tool-json.js');
  // The log keeps the output's beginning; of a failed call Slack keeps the last 240 characters, of any other the first
  // 250 of its last lines. Each cut falls inside a value: after its first character, in its middle, before its last.
  for (const ok of [false, true])
    for (const k of [1, 12, VALUE.length - 1]) {
      const w = await world();
      const head = `${'x'.repeat(TOOL_JSON_MAX - k)}${VALUE}`;
      const output = ok ? `${head}\n1\n2\n3\n${'y'.repeat(249 - 6 - k)}${VALUE}` : `${head}${'y'.repeat(300)}${VALUE}${'z'.repeat(240 - VALUE.length + k)}`;
      await w.t.feed({ t: 'tool', id: 'c1', name: 'Bash', input: { command: 'env' } }, { t: 'tool_result', id: 'c1', ok, output }, w.T.done());
      const all = JSON.stringify([w.got, w.log.journal.read(0, 1000), w.rec]);
      expect(JSON.stringify(w.rec)).toContain(ok ? 'y'.repeat(200) : 'z'.repeat(200)); // Slack does show the output
      if (k === 12) expect(all).toContain('[secret:DEMO');
      for (let n = 1; n < VALUE.length; n++) {
        expect(all.includes(`xxxx${VALUE.slice(0, n)}"`)).toBe(false);
        expect(all.includes(`y${VALUE.slice(0, n)}…`)).toBe(false);
        expect(all.includes(`…${VALUE.slice(-n)}z`)).toBe(false);
      }
    }
});

it('an output too long to read whole loses its middle, and nothing withheld shows at either edge', async () => {
  const { Display, KEPT_HEAD, KEPT_TAIL } = await import('../display.js');
  const { SessionSecrets } = await import('../session-secrets.js');
  const { PromptGuard, WITHHELD } = await import('../prompt-guard.js');
  const { SYSTEM_APPEND } = await import('../system-prompt.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'live-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const secrets = new SessionSecrets(path.join(dir, 's'));
  secrets.apply([{ name: 'DEMO', value: VALUE, scope: 'user' }]);
  const guard = new PromptGuard(true);
  const d = new Display({ secrets, guard });
  const output = (s: string) => (d.shown({ t: 'tool_result', id: 'c', ok: true, output: s })[0] as { output: string }).output;
  const all = Array.from({ length: 350_000 }, (_, i) => `line ${String(i).padStart(6, '0')}\n`).join('');
  const lines = (n: number) => all.slice(0, n);
  /** Both kept parts are what reading all of it would have given there. */
  const same = (raw: string) => {
    const out = output(raw);
    const whole = guard.redact(secrets.redact(raw));
    const [head, tail, more] = out.split(/\n\[… \d+ characters left out …\]\n/);
    if (tail === undefined || more !== undefined || !whole.startsWith(head!) || !whole.endsWith(tail)) throw new Error('not what the whole output shows');
    return out;
  };
  const short = lines(KEPT_HEAD + KEPT_TAIL);
  expect(output(short)).toBe(short);
  const long = same(lines(4 * 1024 * 1024));
  expect(long.length).toBeLessThan(KEPT_HEAD + KEPT_TAIL + 200);
  expect(long.endsWith(lines(4 * 1024 * 1024).slice(-KEPT_TAIL))).toBe(true);
  // A value at every place across each edge: taken out of the whole output, so none of it is left beside the cut.
  for (const at of [-VALUE.length - 1, -VALUE.length, 1 - VALUE.length, -12, -1, 0, 1])
    for (const raw of [`${lines(KEPT_HEAD + at)}${VALUE}${lines(KEPT_TAIL + 9000)}`, `${lines(KEPT_HEAD + 9000)}${VALUE}${lines(KEPT_TAIL + at + 13)}`]) {
      const out = same(raw);
      for (let n = 4; n < VALUE.length; n++) expect(out.includes(`${VALUE.slice(0, n)}\n[…`) || out.includes(`…]\n${VALUE.slice(-n)}`)).toBe(false);
    }
  // A copy of the prompt, of the fewest words that make one and of many, begun at ten places from before each edge to past it.
  const words = SYSTEM_APPEND.split(/\s+/);
  let withheld = 0;
  for (const n of [10, 60])
    for (const sep of [' ', '\n'])
      for (let i = 0; i < 10; i++) {
        const copy = words.slice(200, 200 + n).join(sep);
        const step = Math.ceil(((i - 1) * (copy.length + 40)) / 8);
        for (const before of [KEPT_HEAD - copy.length - 20 + step, KEPT_HEAD + 9000 - copy.length - 20 + step]) {
          const out = same(`${lines(before)} ${copy} ${lines(KEPT_HEAD + KEPT_TAIL + 9000 - before - copy.length)}`);
          for (let j = 0; j + 10 <= n; j++) expect(out.includes(words.slice(200 + j, 210 + j).join(sep))).toBe(false);
          if (out.includes(WITHHELD)) withheld++;
        }
      }
  expect(withheld).toBeGreaterThan(30);
}, 30_000);

it('a subagent\'s answer cut through a value shows none of it, in the log or in Slack', async () => {
  // The log keeps an answer's first 8 KB inline, and the panel in Slack 140 characters of its first line.
  for (const k of [1, 12, VALUE.length - 1]) {
    const w = await world();
    const result = `${'y'.repeat(140 - 1 - k)}${VALUE}\n${'x'.repeat(8 * 1024 - 140 - VALUE.length - k)}${VALUE} and more`;
    await w.t.feed({ t: 'task', id: 'k1', state: 'started', title: `look for ${VALUE}` }, { t: 'task', id: 'k1', state: 'done', result }, w.T.done());
    await w.t.settle();
    const all = JSON.stringify([w.got, w.log.journal.read(0, 1000), w.rec]);
    expect(all).toContain('look for [secret:DEMO]');
    expect(JSON.stringify(w.rec)).toContain('y'.repeat(100)); // the panel does show the answer
    for (let n = 1; n < VALUE.length; n++) {
      expect(all.includes(`${'x'.repeat(8)}${VALUE.slice(0, n)}"`)).toBe(false); // eight: a random id may end in `xm`
      expect(all.includes(`y${VALUE.slice(0, n)}…`)).toBe(false);
    }
  }
});

it('why a turn failed is shown without them, cut after they are taken out', async () => {
  // The harness's words for a failure (an exit with its command line, a provider's error) are kept to 1,000 characters.
  const failed = (w: Awaited<ReturnType<typeof world>>) => (w.log.journal.read(0, 1000).find((e) => e.type === 'turn.failed')!.data as { error: { code: string; message: string; detail?: string } }).error;
  const clean = (w: Awaited<ReturnType<typeof world>>, pad: string) => {
    const all = JSON.stringify([w.got, w.log.journal.read(0, 1000), w.rec]);
    for (const s of [VALUE, w.guarded.slice(20, 80)]) expect(all.includes(s)).toBe(false);
    for (let n = 1; n < VALUE.length; n++) expect(all.includes(`${pad.repeat(8)}${VALUE.slice(0, n)}"`)).toBe(false); // eight: a random id may end in `zm`
  };
  for (const k of [1, 12, VALUE.length - 1]) {
    const cut = (pad: string) => `${pad.repeat(1000 - k)}${VALUE} and more`;
    // The process ends under the turn: its last word is in the log and in the thread, the same text.
    let w = await world();
    w.t.h.fail(new Error(cut('z')));
    await w.t.settle();
    expect(failed(w)).toMatchObject({ code: 'runtime_failed', detail: expect.stringMatching(/^z{900,}\[/) });
    expect(failed(w).detail!.length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(w.rec)).toContain(`agent process ended: ${failed(w).detail}`);
    clean(w, 'z');
    // The model's provider refuses, and the harness ends the turn in its own word.
    w = await world();
    await w.t.feed({ t: 'error', kind: 'model', message: cut('y') }, { t: 'turn_ended', reason: 'error', detail: cut('z') });
    expect(failed(w)).toMatchObject({ code: 'model_rejected', message: expect.stringMatching(/^y{900,}\[/), detail: expect.stringMatching(/^z{900,}\[/) });
    expect(failed(w).message.length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(w.rec)).toContain(`⏹ ${failed(w).detail}`);
    clean(w, 'y'), clean(w, 'z');
  }
  const w = await world();
  w.t.h.fail(new Error(`exit 1: env TOKEN=${VALUE} then ${w.guarded} and no more words than these few that follow it here.`));
  await w.t.settle();
  expect(failed(w).detail).toMatch(/^exit 1: env TOKEN=\[secret:DEMO\] then \[withheld: internal instructions\] .*follow it here\.$/);
  expect(JSON.stringify(w.rec)).toContain(`agent process ended: ${failed(w).detail}`);
  clean(w, 'z');
});

it('nothing of them is shown wherever a delta ends, and a copy of the prompt is counted once', async () => {
  const { Display } = await import('../display.js');
  const { SessionSecrets } = await import('../session-secrets.js');
  const { PromptGuard } = await import('../prompt-guard.js');
  const { SYSTEM_APPEND } = await import('../system-prompt.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'live-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const secrets = new SessionSecrets(path.join(dir, 's'));
  secrets.apply([{ name: 'DEMO', value: VALUE, scope: 'user' }]);
  const words = SYSTEM_APPEND.split(/\s+/);
  const copy = words.slice(200, 230).join(' ');
  // The copy alone, after nine words of it that come to nothing, around the value, and with the value inside a reminder's tag.
  const raws = [
    `Told: ${copy} and no more.`,
    `${words.slice(200, 209).join(' ')} ${copy}`,
    `${words.slice(200, 215).join(' ')} ${VALUE} ${words.slice(215, 230).join(' ')}`,
    `x${VALUE.slice(0, 10)}${VALUE} made-up-<system-reminder>${HIDDEN} ${VALUE}</system-reminder>value-0123456789 ${copy.toUpperCase()}`,
  ];
  const never = [VALUE.slice(0, 12), VALUE.slice(-12), HIDDEN, words.slice(204, 214).join(' '), words.slice(215, 226).join(' ')];
  let trips = 0;
  const guard = new PromptGuard(true, () => trips++);
  for (const raw of raws)
    for (const kind of ['text', 'thinking'] as const) {
      trips = 0;
      const one = new Display({ secrets, guard });
      const whole = one.whole(raw);
      const copies = trips;
      expect(copies).toBeGreaterThan(0);
      for (let i = 0; i <= raw.length; i++) {
        trips = 0;
        const d = new Display({ secrets, guard });
        const records: HarnessEvent[] = [{ t: 'block', phase: 'start', id: '0', kind }, { t: 'live', kind, id: '0', delta: raw.slice(0, i) }, { t: 'live', kind, id: '0', delta: raw.slice(i) }, ...close(kind, raw)];
        const out = records.flatMap((e) => d.shown(e));
        const deltas = out.map((e) => (e.t === 'live' ? e.delta : '')).join('');
        for (const s of never) if (JSON.stringify(out).toLowerCase().includes(s.toLowerCase())) throw new Error(`shown, cut at ${i} of ${raws.indexOf(raw)}`);
        if (deltas.replace(/\s+/g, ' ') !== whole.replace(/\s+/g, ' ') || trips !== copies) throw new Error(`cut at ${i} of ${raws.indexOf(raw)}: ${trips} counted`);
      }
    }
});

it('the deltas of a block add up to its completed text, to its last space', async () => {
  // What could still be a <no-reply/> waits (silence.ts): a block's end, or a stopped turn's, gives it up.
  for (const raw of ['Done.\n\n', 'Compare a <no', 'Half a mark <no-rep', 'All of it.\n\n<no-reply/>\n', '<no-reply/>']) {
    for (const size of [1, 4, 10_000]) {
      const w = await world();
      await w.t.feed(open('text'), ...live('text', raw, size), ...close('text', raw), w.T.done());
      const completed = w.log.journal.read(0, 1000).filter((e) => e.type === 'message.completed').map((e) => (e.data as { text: string }).text).join('');
      expect(w.shown('message.delta')).toBe(completed);
      expect(completed).not.toContain('<no-reply/>');
    }
  }
  const w = await world();
  await w.t.feed(open('text'), ...live('text', 'Stopped at a <no', 4), { t: 'turn_ended', reason: 'interrupted' });
  expect(w.shown('message.delta')).toBe('Stopped at a <no');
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

it('refuses withheld card text even in unused state, before recording or posting', async () => {
  const w = await world();
  const elements = { c: { type: 'Card', props: { title: 'Numbers' }, children: [] } };
  for (const text of [VALUE, w.guarded, `<system-reminder>${HIDDEN}</system-reminder>`]) {
    const result = await w.t.sess.postCard({ root: 'c', elements, state: { extra: text } });
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, w.rec, w.log.journal.read(0, 1000)])).not.toContain(text);
  }
  expect(w.log.journal.read(0, 1000).some((e) => e.type === 'card.posted')).toBe(false);
});
