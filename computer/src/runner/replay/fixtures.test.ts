// The fixtures of design 029's S2: for each kind of turn, what the machine
// reported (journal events, live deltas) and what the runner sent Slack (every
// call at the client boundary, with its outcome and time). RECORD=1 writes
// them; otherwise each scenario must reproduce its fixture exactly, so a
// change to what Slack is sent, or when, shows here as a diff.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openLog, tempSession } from '../../api/testing.js';
import type { HarnessEvent, TaskRecord } from '../harness/types.js';
import type { Script } from './record.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const T0 = Date.parse('2026-10-26T00:00:00Z');
const DIR = path.join(import.meta.dirname, 'fixtures');
const OWNER = { slackUserId: 'U1', userId: 'usr_ann', name: 'Ann', dir: 'u1', gitName: 'Ann', gitEmail: 'ann@x' };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function world(o: { script?: Script; kind?: 'thread' | 'channel'; fresh?: boolean } = {}) {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'], now: T0 });
  // A file's bytes go to Slack's upload URL with fetch.
  vi.stubGlobal('fetch', async () => new Response('OK'));
  const T = await import('../api/testing.js');
  const R = await import('./record.js');
  const { SessionApi } = await import('../api/api.js');
  const tl = new R.Timeline(T0);
  const t = T.fakeSession([], { kind: o.kind, fresh: o.fresh, slack: R.recordingSlack(tl, o.script) });
  const tmp = tempSession();
  const log = await openLog(tmp.file, tmp.sessionId);
  const api = new SessionApi(log, t.sess, { owner: OWNER, suspend: () => {} });
  const sub = log.subscribe({ deltas: true, onEvent: tl.event, onDelta: tl.delta, onDetached: () => {} });
  if ('error' in sub) throw new Error(sub.error.message);
  cleanups.push(async () => (sub.close(), t.sess.end(), await log.release(), tmp.cleanup()));
  /** Feed the harness's events one at a time, `ms` apart, as a model streams them. */
  const stream = async (ms: number, ...es: HarnessEvent[]) => {
    for (const e of es) {
      t.h.push(e);
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    }
  };
  return { T, R, t, tl, api, stream, sess: t.sess };
}
type World = Awaited<ReturnType<typeof world>>;

const words = (n: number, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i} `);
const start: HarnessEvent = { t: 'request', phase: 'start' };
const task = (id: string, o: Partial<TaskRecord>): HarnessEvent => ({ t: 'task', id, ...o }) as HarnessEvent;

interface Scenario {
  script?: Script;
  kind?: 'thread' | 'channel';
  fresh?: boolean;
  run(w: World): Promise<void>;
}

/** A button press. Not `t.press`: that awaits the handler before time moves, and this client answers in time. */
async function press(t: { prompts: Map<string, { onAction(value: string, user: string): Promise<unknown> }>; settle(ms?: number): Promise<void> }, value: string, user = 'U1') {
  const done = [...t.prompts.values()].at(-1)!.onAction(value, user);
  await t.settle(1000);
  await done;
}

const realTimeout = setTimeout;
/** Time moving with real pauses in it, for a step that reads the disk: the disk answers in real time, and a fixture may not depend on how fast. */
async function withDisk(ms: number) {
  for (let t = 0; t < ms; t += 20) {
    await vi.advanceTimersByTimeAsync(20);
    await new Promise((r) => realTimeout(r, 4));
  }
}

const scenarios: Record<string, Scenario> = {
  normal: {
    async run({ T, t, stream }) {
      await t.send('why is the build red?');
      await stream(80, start, T.first(), ...T.thinking('0', 'Looking at the last run.'), ...T.text('1', ...words(12)));
      await stream(80, ...T.tool('tu_1', 'Bash', { command: 'npm test', description: 'Run the tests' }));
      await t.settle(5000);
      await stream(80, T.result('tu_1', '12 passed'), start, T.first(1500), ...T.text('0', ...words(20, 'more')), T.done());
      await t.settle(3000);
    },
  },
  silent: {
    async run({ T, t, stream }) {
      const { SILENT } = await import('../system-prompt.js');
      await t.send('lunch anyone?', 'U2', false);
      await stream(80, start, T.first(), ...T.text('0', SILENT), T.done());
      await t.settle(3000);
    },
  },
  'unaddressed-spoken': {
    async run({ T, t, stream }) {
      await t.send('the deploy looks stuck', 'U2', false);
      await stream(80, start, T.first(), ...T.text('0', ...words(8)), ...T.tool('tu_1', 'Bash', { command: 'ls' }), T.result('tu_1', 'ok'));
      await stream(80, start, T.first(), ...T.text('0', 'It is not stuck.'), T.done());
      await t.settle(3000);
    },
  },
  interrupted: {
    async run({ T, t, stream }) {
      await t.send('rebuild everything');
      await stream(80, start, T.first(), ...T.text('0', ...words(10)), ...T.tool('tu_1', 'Bash', { command: 'make all' }));
      await t.settle(2000);
      await stream(80, { t: 'turn_ended', reason: 'interrupted' });
      await t.settle(3000);
    },
  },
  'tool-only': {
    async run({ T, t, stream }) {
      await t.send('tidy the branch');
      await stream(80, start, T.first(), ...T.tool('tu_1', 'Bash', { command: 'git status' }), T.result('tu_1', 'clean'));
      await stream(80, start, T.first(), ...T.tool('tu_2', 'Read', { file_path: `${T.CWD}/a.ts` }), T.result('tu_2', 'x'.repeat(200)), T.done());
      await t.settle(3000);
    },
  },
  'multi-block': {
    async run({ T, t, stream }) {
      await t.send('walk me through it');
      for (let i = 0; i < 10; i++) {
        await stream(80, start, T.first(), ...T.text('0', ...words(6, `part${i}-`)), ...T.tool(`tu_${i}`, 'Bash', { command: `step ${i}` }), T.result(`tu_${i}`, 'ok'));
        await t.settle(1500);
      }
      await stream(80, start, T.first(), ...T.text('0', 'Done.'), T.done());
      await t.settle(3000);
    },
  },
  rotation: {
    async run({ T, t, stream }) {
      await t.send('write it all out');
      const para = `${'lorem ipsum dolor sit amet '.repeat(18)}\n\n`;
      await stream(30, start, T.first(), ...T.text('0', ...Array.from({ length: 30 }, () => para)), T.done());
      await t.settle(3000);
    },
  },
  question: {
    async run({ T, t, stream }) {
      await t.send('set up the database');
      await stream(80, start, T.first(), ...T.text('0', 'One thing first.'), ...T.tool('tu_q', 'AskUserQuestion', {}));
      t.gate('AskUserQuestion', { questions: [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] }, 'tu_q', 'question');
      await t.settle(2000);
      await press(t, '0.0');
      await stream(80, T.result('tu_q', 'Postgres'), start, T.first(), ...T.text('0', 'Postgres it is.'), T.done());
      await t.settle(3000);
    },
  },
  approval: {
    async run({ T, t, stream }) {
      await t.send('clean the build directory');
      await stream(80, start, T.first(), ...T.text('0', 'I will remove it.'), ...T.tool('tu_1', 'Bash', { command: 'rm -rf build' }));
      t.gate('Bash', { command: 'rm -rf build' }, 'tu_1', 'command');
      await t.settle(2000);
      await press(t, 'allow');
      await stream(80, T.result('tu_1', ''), start, T.first(), ...T.text('0', 'Removed.'), T.done());
      await t.settle(3000);
    },
  },
  file: {
    async run({ T, t, stream, sess }) {
      writeFileSync(path.join(T.CWD, 'chart.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
      await t.send('show me the chart');
      await stream(80, start, T.first(), ...T.text('0', 'Here is the chart.'), ...T.tool('tu_f', 'mcp__calvin__send_file', { path: 'chart.png' }));
      const sent = sess.sendFile({ path: 'chart.png', comment: 'Usage by day', title: 'Usage' }, T.CWD, 'tool', 'tu_f');
      await withDisk(4000);
      await sent;
      await stream(80, T.result('tu_f', 'Sent chart.png'), start, T.first(), ...T.text('0', 'That is the week.'), T.done());
      await t.settle(3000);
    },
  },
  card: {
    async run({ T, t, stream, sess }) {
      await t.send('give me the numbers');
      await stream(80, start, T.first(), ...T.text('0', 'The numbers:'), ...T.tool('tu_c', 'mcp__calvin__post_card', {}));
      const spec = { root: 'c', elements: { c: { type: 'Card', props: { title: 'Numbers' }, children: [] } } };
      const sent = sess.postCard(spec as never);
      await t.settle(2000);
      await sent;
      await stream(80, T.result('tu_c', 'Posted'), start, T.first(), ...T.text('0', 'That is all.'), T.done());
      await t.settle(3000);
    },
  },
  paywall: {
    async run({ t, stream }) {
      await t.send('do the thing');
      await stream(80, start, { t: 'limit', kind: 'credits' }, { t: 'turn_ended', reason: 'error', detail: 'credits' });
      await t.settle(3000);
    },
  },
  'background-agent': {
    async run({ T, t, stream }) {
      await t.send('look into the flaky test in the background');
      await stream(80, start, T.first(), ...T.text('0', 'Starting an agent.'), ...T.tool('tu_a', 'Task', { description: 'flaky test', prompt: 'find it' }));
      await stream(80, task('tk_1', { state: 'started', title: 'flaky test', agentType: 'Explore', background: true }), T.result('tu_a', 'started'));
      await stream(80, start, T.first(), ...T.text('0', 'It runs; I will report.'), T.done());
      await t.settle(3000);
      await stream(3000, task('tk_1', { state: 'progress', doing: 'Reading the test', tools: 2, tokens: 1500 }), task('tk_1', { state: 'progress', doing: 'Running it 20 times', tools: 5, tokens: 4200 }));
      await stream(80, task('tk_1', { state: 'done', result: 'It races on the port.' }));
      await t.settle(6000);
    },
  },
  'stream-unavailable': {
    script: (m) => (m === 'chat.startStream' ? { error: 'missing_scope' } : undefined),
    async run({ T, t, stream }) {
      await t.send('why is the build red?');
      await stream(80, start, T.first(), ...T.text('0', ...words(30)), ...T.tool('tu_1', 'Bash', { command: 'npm test' }), T.result('tu_1', 'ok'));
      await stream(80, start, T.first(), ...T.text('0', ...words(10, 'more')), T.done());
      await t.settle(3000);
    },
  },
  'stream-refused-once': {
    script: (m, _a, nth) => (m === 'chat.startStream' && nth === 1 ? { error: 'internal_error' } : undefined),
    async run({ T, t, stream }) {
      await t.send('why is the build red?');
      await stream(80, start, T.first(), ...T.text('0', ...words(30)), T.done());
      await t.settle(3000);
    },
  },
  'append-refused': {
    script: (m, _a, nth) => (m === 'chat.appendStream' && nth === 2 ? { error: 'message_not_in_streaming_state' } : undefined),
    async run({ T, t, stream }) {
      await t.send('why is the build red?');
      await stream(80, start, T.first(), ...T.text('0', ...words(40)), T.done());
      await t.settle(3000);
    },
  },
};

describe('what Slack is sent, beside what the machine reports', () => {
  for (const [name, s] of Object.entries(scenarios)) {
    it(name, async () => {
      const w = await world(s);
      await s.run(w);
      const got = w.R.stable(name, w.tl.entries);
      const file = path.join(DIR, `${name}.json`);
      if (process.env.RECORD === '1' || !existsSync(file)) {
        if (process.env.RECORD !== '1') throw new Error(`no fixture ${name}: record it with RECORD=1`);
        mkdirSync(DIR, { recursive: true });
        writeFileSync(file, `${JSON.stringify(got, null, 1)}\n`);
        return;
      }
      expect(got).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    });
  }
});
