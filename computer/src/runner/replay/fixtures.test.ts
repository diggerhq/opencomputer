// The fixtures of design 029's S2: for each kind of turn, what the machine
// reported (journal events, live deltas) and what the runner sent Slack (every
// call at the client boundary, with its outcome and time). RECORD=1 writes
// them; otherwise each scenario must reproduce its fixture exactly, so a
// change to what Slack is sent, or when, shows here as a diff.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HarnessEvent, TaskRecord } from '../harness/types.js';
import { type World, type WorldOptions, world } from './world.js';

vi.mock('../harness/claude/process.js', () => ({
  startHarness: () => {
    throw new Error('the test runs a fake harness');
  },
}));
vi.mock('../harness/claude/mcp.js', () => ({ calvinServer: () => ({}) }));
vi.mock('../../workspace.js', async (orig) => ({ ...(await orig<object>()), gitBranch: async () => 'main', gitDiff: async () => '' }));

const DIR = path.join(import.meta.dirname, 'fixtures');

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const words = (n: number, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i} `);
const start: HarnessEvent = { t: 'request', phase: 'start' };
const task = (id: string, o: Partial<TaskRecord>): HarnessEvent => ({ t: 'task', id, ...o }) as HarnessEvent;

interface Scenario extends WorldOptions {
  run(w: World): Promise<void>;
}

const scenarios: Record<string, Scenario> = {
  normal: {
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.thinking('0', 'Looking at the last run.'), ...T.text('1', ...words(12)));
      await stream(80, ...T.tool('tu_1', 'Bash', { command: 'npm test', description: 'Run the tests' }));
      await pass(5000);
      await stream(80, T.result('tu_1', '12 passed'), start, T.first(1500), ...T.text('0', ...words(20, 'more')), T.done());
      await pass(3000);
    },
  },
  silent: {
    async run({ T, stream, pass, send }) {
      const { SILENT } = await import('../system-prompt.js');
      send('lunch anyone?', 'U2', false), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', SILENT), T.done());
      await pass(3000);
    },
  },
  'unaddressed-spoken': {
    async run({ T, stream, pass, send }) {
      send('the deploy looks stuck', 'U2', false), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(8)), ...T.tool('tu_1', 'Bash', { command: 'ls' }), T.result('tu_1', 'ok'));
      await stream(80, start, T.first(), ...T.text('0', 'It is not stuck.'), T.done());
      await pass(3000);
    },
  },
  'inline-steer': {
    async run({ T, stream, pass, send, platform }) {
      const { SILENT } = await import('../system-prompt.js');
      platform('check the build'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Checking.'), ...T.tool('tu_1', 'Bash', { command: 'make' }));
      await pass(1000);
      send("I'll ask the agent later", 'U2', 'inline'), await pass(2000);
      await stream(80, T.result('tu_1', 'ok'), start, T.first(), ...T.text('0', SILENT), T.done());
      await pass(3000);
    },
  },
  interrupted: {
    async run({ T, stream, pass, send }) {
      send('rebuild everything'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(10)), ...T.tool('tu_1', 'Bash', { command: 'make all' }));
      await pass(2000);
      await stream(80, { t: 'turn_ended', reason: 'interrupted' });
      await pass(3000);
    },
  },
  'tool-only': {
    async run({ T, stream, pass, send }) {
      send('tidy the branch'), await pass(1000);
      await stream(80, start, T.first(), ...T.tool('tu_1', 'Bash', { command: 'git status' }), T.result('tu_1', 'clean'));
      await stream(80, start, T.first(), ...T.tool('tu_2', 'Read', { file_path: `${T.CWD}/a.ts` }), T.result('tu_2', 'x'.repeat(200)), T.done());
      await pass(3000);
    },
  },
  'multi-block': {
    async run({ T, stream, pass, send }) {
      send('walk me through it'), await pass(1000);
      for (let i = 0; i < 10; i++) {
        await stream(80, start, T.first(), ...T.text('0', ...words(6, `part${i}-`)), ...T.tool(`tu_${i}`, 'Bash', { command: `step ${i}` }), T.result(`tu_${i}`, 'ok'));
        await pass(1500);
      }
      await stream(80, start, T.first(), ...T.text('0', 'Done.'), T.done());
      await pass(3000);
    },
  },
  rotation: {
    async run({ T, stream, pass, send }) {
      send('write it all out'), await pass(1000);
      const para = `${'lorem ipsum dolor sit amet '.repeat(18)}\n\n`;
      await stream(30, start, T.first(), ...T.text('0', ...Array.from({ length: 30 }, () => para)), T.done());
      await pass(3000);
    },
  },
  question: {
    async run({ T, stream, pass, send, gate, press }) {
      send('set up the database'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'One thing first.'), ...T.tool('tu_q', 'AskUserQuestion', {}));
      gate('AskUserQuestion', { questions: [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] }, 'tu_q', 'question');
      await pass(2000);
      press('0.0'), await pass(1000);
      await stream(80, T.result('tu_q', 'Postgres'), start, T.first(), ...T.text('0', 'Postgres it is.'), T.done());
      await pass(3000);
    },
  },
  approval: {
    async run({ T, stream, pass, send, gate, press }) {
      send('clean the build directory'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'I will remove it.'), ...T.tool('tu_1', 'Bash', { command: 'rm -rf build' }));
      gate('Bash', { command: 'rm -rf build' }, 'tu_1', 'command');
      await pass(2000);
      press('allow'), await pass(1000);
      await stream(80, T.result('tu_1', ''), start, T.first(), ...T.text('0', 'Removed.'), T.done());
      await pass(3000);
    },
  },
  'question-partial': {
    async run({ T, stream, pass, send, gate, press }) {
      send('set up the database'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Two things first.'), ...T.tool('tu_q', 'AskUserQuestion', {}), ...T.tool('tu_1', 'Bash', { command: 'ls' }), T.result('tu_1', 'ok'));
      const options = (...labels: string[]) => labels.map((label) => ({ label }));
      gate('AskUserQuestion', { questions: [{ question: 'Which database?', header: 'Database', options: options('Postgres', 'SQLite') }, { question: 'Which region?', header: 'Region', options: options('Europe', 'US') }] }, 'tu_q', 'question');
      await pass(2000);
      press('0.1', 'U2'), await pass(2000);
      send('the one nearest to Lisbon'), await pass(1000);
      await stream(80, T.result('tu_q', 'SQLite, nearest to Lisbon'), start, T.first(), ...T.text('0', 'SQLite, in Europe.'), T.done());
      await pass(3000);
    },
  },
  'approval-stopped': {
    async run({ T, stream, pass, send, gate, command }) {
      send('clean the build directory'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'I will remove it.'), ...T.tool('tu_1', 'Bash', { command: 'rm -rf build' }));
      gate('Bash', { command: 'rm -rf build' }, 'tu_1', 'command', 'Removes every built file');
      await pass(2000);
      command('!stop'), await pass(500);
      await stream(80, { t: 'turn_ended', reason: 'interrupted' });
      await pass(3000);
    },
  },
  file: {
    async run({ T, stream, pass, send, file }) {
      send('show me the chart'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Here is the chart.'), ...T.tool('tu_f', 'mcp__calvin__send_file', { path: 'chart.png' }));
      file({ path: 'chart.png', comment: 'Usage by day', title: 'Usage' }, 'tu_f');
      await pass(4000);
      await stream(80, T.result('tu_f', 'Sent chart.png'), start, T.first(), ...T.text('0', 'That is the week.'), T.done());
      await pass(3000);
    },
  },
  card: {
    async run({ T, stream, pass, send, card }) {
      send('give me the numbers'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'The numbers:'), ...T.tool('tu_c', 'mcp__calvin__post_card', {}));
      const spec = { root: 'c', elements: { c: { type: 'Card', props: { title: 'Numbers' }, children: [] } } };
      card(spec, 'tu_c');
      await pass(2000);
      await stream(80, T.result('tu_c', 'Posted'), start, T.first(), ...T.text('0', 'That is all.'), T.done());
      await pass(3000);
    },
  },
  paywall: {
    async run({ stream, pass, send }) {
      send('do the thing'), await pass(1000);
      await stream(80, start, { t: 'limit', kind: 'credits' }, { t: 'turn_ended', reason: 'error', detail: 'credits' });
      await pass(3000);
    },
  },
  // Refused for credits after it had said something: what it said stays, the turn fails as `credits` (no ⏹ reason in Slack).
  'paywall-spoken': {
    async run({ T, stream, pass, send }) {
      send('do the thing'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Looking.'), { t: 'limit', kind: 'credits' }, { t: 'turn_ended', reason: 'error', detail: 'credits' });
      await pass(3000);
    },
  },
  'background-agent': {
    async run({ T, stream, pass, send }) {
      send('look into the flaky test in the background'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Starting an agent.'), ...T.tool('tu_a', 'Task', { description: 'flaky test', prompt: 'find it' }));
      await stream(80, task('tk_1', { state: 'started', title: 'flaky test', agentType: 'Explore', background: true }), T.result('tu_a', 'started'));
      await stream(80, start, T.first(), ...T.text('0', 'It runs; I will report.'), T.done());
      await pass(3000);
      await stream(3000, task('tk_1', { state: 'progress', doing: 'Reading the test', tools: 2, tokens: 1500 }), task('tk_1', { state: 'progress', doing: 'Running it 20 times', tools: 5, tokens: 4200 }));
      await stream(80, task('tk_1', { state: 'done', result: 'It races on the port.' }));
      await pass(6000);
    },
  },
  'stream-unavailable': {
    script: (m) => (m === 'chat.startStream' ? { error: 'missing_scope' } : undefined),
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(30)), ...T.tool('tu_1', 'Bash', { command: 'npm test' }), T.result('tu_1', 'ok'));
      await stream(80, start, T.first(), ...T.text('0', ...words(10, 'more')), T.done());
      await pass(3000);
    },
  },
  // An edited message that waits is written once, and again only when it changed; a refused edit is made again at the next flush.
  'edit-idle': {
    script: (m, _a, nth) => (m === 'chat.startStream' ? { error: 'missing_scope' } : m === 'chat.update' && nth === 1 ? { error: 'ratelimited' } : undefined),
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(12)));
      await pass(10000);
      await stream(80, ...T.text('1', ...words(6, 'more')));
      await pass(10000);
      await stream(80, ...T.text('2', ...words(6, 'last')), T.done());
      await pass(3000);
    },
  },
  'stream-refused-once': {
    script: (m, _a, nth) => (m === 'chat.startStream' && nth === 1 ? { error: 'internal_error' } : undefined),
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(30)), T.done());
      await pass(3000);
    },
  },
  'append-refused': {
    script: (m, _a, nth) => (m === 'chat.appendStream' && nth === 2 ? { error: 'message_not_in_streaming_state' } : undefined),
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(40)), T.done());
      await pass(3000);
    },
  },
  'steer-taken': {
    async run({ T, stream, pass, send }) {
      send('run the tests'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Running them.'), ...T.tool('tu_1', 'Bash', { command: 'npm test' }));
      await pass(2000);
      send('and the linter too'), await pass(1000);
      await stream(80, T.result('tu_1', '12 passed'), start, T.first(), ...T.text('0', 'Tests pass; now the linter.'), ...T.tool('tu_2', 'Bash', { command: 'npm run lint' }), T.result('tu_2', 'clean'));
      await stream(80, start, T.first(), ...T.text('0', 'Both are green.'), T.done());
      await pass(3000);
    },
  },
  'steer-held': {
    async run({ T, stream, pass, send }) {
      send('watch the deploy'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Watching.'), ...T.tool('tu_1', 'Bash', { command: 'gh run watch' }));
      await pass(1000);
      send('is it done yet?'), await pass(12000);
      await stream(80, T.result('tu_1', 'completed'), start, T.first(), ...T.text('0', 'It is done.'), T.done());
      await pass(3000);
    },
  },
  // A message from the web: its turn starts beside the call that shows it in the thread, and what the turn posts goes below it.
  'web-echo': {
    script: (method, args) => (method === 'chat.postMessage' && /from the API/.test(String(args.text)) ? { ms: 500 } : undefined),
    async run({ T, stream, pass, web }) {
      web('why is the build red?'), await pass(100);
      await stream(80, start, T.first(), ...T.text('0', ...words(6)), ...T.tool('tu_1', 'Bash', { command: 'npm test' }));
      await pass(1500);
      web('and the lint?'), await pass(300);
      await stream(80, T.result('tu_1', '12 passed'), start, T.first(), ...T.text('0', ...words(8, 'more')), T.done());
      await pass(3000);
    },
  },
  'notice-command': {
    async run({ pass, command }) {
      command('!mode plan'), await pass(1000);
      command('!nope'), await pass(1000);
    },
  },
  'notice-failure': {
    async run({ T, stream, pass, send, crash }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(8)), ...T.tool('tu_1', 'Bash', { command: 'npm test' }));
      await pass(2000);
      crash('exit 137'), await pass(3000);
    },
  },
  'tool-across-request': {
    async run({ T, stream, pass, send }) {
      send('build and test'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'Both at once.'), ...T.tool('tu_1', 'Bash', { command: 'make' }), ...T.tool('tu_2', 'Bash', { command: 'npm test' }));
      await stream(80, T.result('tu_1', 'built'), start, T.first(), ...T.text('0', 'Built; the tests still run.'));
      await pass(4000);
      await stream(80, T.result('tu_2', '12 passed'), start, T.first(), ...T.text('0', 'And they pass.'), T.done());
      await pass(3000);
    },
  },
  'subagent-tools': {
    async run({ T, stream, pass, send }) {
      send('find where the port is set'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'An agent looks.'), ...T.tool('tu_a', 'Task', { description: 'find the port', prompt: 'find it' }));
      await stream(80, task('tk_1', { state: 'started', title: 'find the port', agentType: 'Explore', background: false }));
      await stream(400, ...T.tool('tu_s1', 'Grep', { pattern: 'PORT' }, 'tu_a'), T.result('tu_s1', 'src/server.ts:4'), ...T.tool('tu_s2', 'Read', { file_path: `${T.CWD}/src/server.ts` }, 'tu_a'), T.result('tu_s2', 'x'.repeat(200)));
      await stream(80, task('tk_1', { state: 'done', result: 'In src/server.ts.' }), T.result('tu_a', 'In src/server.ts.'));
      await stream(80, start, T.first(), ...T.text('0', 'It is set in src/server.ts.'), T.done());
      await pass(3000);
    },
  },
  compaction: {
    async run({ T, stream, pass, send }) {
      send('carry on with the migration'), await pass(1000);
      await stream(80, start, T.first(180000), ...T.text('0', 'Next table.'), ...T.tool('tu_1', 'Bash', { command: 'migrate users' }), T.result('tu_1', 'ok'));
      await stream(80, { t: 'compaction', phase: 'start' });
      await pass(20000);
      await stream(80, { t: 'compaction', phase: 'summary', summaryChars: 4000 }, { t: 'compaction', phase: 'end', trigger: 'auto', before: 180000, durationMs: 20000 });
      await stream(80, start, T.first(30000), ...T.text('0', 'Users are migrated.'), T.done());
      await pass(3000);
    },
  },
  // What the runner writes of a request for a secret or a connection: the call's step. The button is the gateway's message, not written here.
  requests: {
    async run({ T, stream, pass, send }) {
      send('file the bug in Linear'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', 'I need two things.'), ...T.tool('tu_s', 'mcp__calvin__request_secret', { name: 'SENTRY_TOKEN', reason: 'to read the trace' }), T.result('tu_s', 'Asked for SENTRY_TOKEN.'));
      await stream(80, start, T.first(), ...T.tool('tu_c', 'mcp__calvin__request_connection', { service: 'linear', reason: 'to file the bug' }), T.result('tu_c', 'Asked for linear in the thread.'));
      await stream(80, start, T.first(), ...T.text('0', 'I asked for both; I go on when they are set.'), T.done());
      await pass(3000);
    },
  },
  channel: {
    kind: 'channel',
    async run({ T, stream, pass, send }) {
      send('why is the build red?'), await pass(1000);
      await stream(80, start, T.first(), ...T.text('0', ...words(12)), ...T.tool('tu_1', 'Bash', { command: 'npm test' }), T.result('tu_1', '12 passed'));
      await stream(80, start, T.first(1500), ...T.text('0', ...words(20, 'more')), T.done());
      await pass(3000);
    },
  },
};

describe('what Slack is sent, beside what the machine reports', () => {
  for (const [name, s] of Object.entries(scenarios)) {
    it(name, async () => {
      const w = await world(s);
      cleanups.push(w.close);
      await s.run(w);
      await w.done();
      const got = w.R.stable(name, w.tl.entries, s.kind);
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

/** A timeline without the lookups of names, its calls numbered as if there were none. */
function withoutLookups(entries: Record<string, unknown>[]) {
  const lookups = new Set(entries.filter((e) => e.out === 'call' && /^(users|conversations)\.info$/.test(String(e.method))).map((e) => e.n));
  const n = new Map<unknown, number>();
  const left = entries.filter((e) => !(e.out && lookups.has(e.n)));
  for (const e of left) if (e.out === 'call') n.set(e.n, n.size + 1);
  return { asked: lookups.size, entries: left.map((e) => (e.out ? { ...e, n: n.get(e.n) } : e)) };
}

// The names are asked by the platform before the message reaches the machine (design 029, S5): the wait moves, and
// nothing else changes.
describe('the same turns with their messages typed', () => {
  for (const [name, s] of Object.entries(scenarios)) {
    if (process.env.RECORD === '1') break;
    it(name, async () => {
      const w = await world({ ...s, typed: true });
      cleanups.push(w.close);
      await s.run(w);
      await w.done();
      const got = withoutLookups(w.R.stable(name, w.tl.entries, s.kind).entries as never);
      expect(got.asked).toBe(0);
      expect(got.entries).toEqual(withoutLookups(JSON.parse(readFileSync(path.join(DIR, `${name}.json`), 'utf8')).entries).entries);
    });
  }
});
