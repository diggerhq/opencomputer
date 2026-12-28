// Session and the fork compaction together (shadow.ts): the harness is a fake
// the test feeds, Slack is the printing fake; nothing is spawned.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSlack } from '../dev/fake-slack.js';
import type { HarnessSpec } from './harness/claude/process.js';
import type { SessionHooks } from './session-types.js';
import type { DocTurn } from './doc-turn.js';
import type { StartBlock as StartBlockType } from './start-block.js';
import { configureShadow, DEFAULT_SHADOW } from './harness/claude/shadow.js';

/** A harness the test feeds; `newId` tells a fork from the live one. */
function fakeQuery(inbox: AsyncIterable<unknown>, spec: HarnessSpec) {
  const queue: SDKMessage[] = [];
  let wake: (() => void) | undefined;
  const q = {
    spec,
    closed: false,
    interrupted: 0,
    /** The messages it was sent. */
    sent: [] as string[],
    feed(m: object) {
      queue.push(m as SDKMessage);
      wake?.();
    },
    [Symbol.asyncIterator]() {
      return q;
    },
    async next(): Promise<IteratorResult<SDKMessage>> {
      while (!queue.length && !q.closed) await new Promise<void>((r) => (wake = r));
      return q.closed ? { done: true, value: undefined } : { done: false, value: queue.shift()! };
    },
    async interrupt() {
      q.interrupted++;
    },
    close() {
      q.closed = true;
      wake?.();
    },
    initializationResult: async () => ({}),
    setModel: async () => {},
    setPermissionMode: async () => {},
  };
  void (async () => {
    for await (const m of inbox) q.sent.push(JSON.stringify(m));
  })();
  return q;
}
type Fake = ReturnType<typeof fakeQuery>;
const harnesses: Fake[] = [];
vi.mock('./harness/claude/process.js', () => ({
  startHarness: (inbox: AsyncIterable<unknown>, spec: HarnessSpec) => harnesses[harnesses.push(fakeQuery(inbox, spec)) - 1] as unknown as Query,
}));
vi.mock('./skills.js', () => ({ ensureSkills: () => [] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({ ...(await orig<object>()), deleteSession: async () => {} }));

const { Session } = await import('./session.js');
const { StartBlock } = await import('./start-block.js');

const start = (read: number) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'message_start', message: { usage: { input_tokens: 2, cache_read_input_tokens: read, cache_creation_input_tokens: 0 } } },
});
const text = (t: string) => ({
  type: 'stream_event',
  parent_tool_use_id: null,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } },
});
const result = { type: 'result', subtype: 'success', total_cost_usd: 0.01 };
const requesting = { type: 'system', subtype: 'status', status: 'requesting' };

async function setup(hooks: SessionHooks = {}) {
  harnesses.length = 0;
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'calvin-shadow-'));
  const s = new Session(
    { key: 'k', kind: 'thread', channel: 'C', threadTs: '1.0', userId: 'U', cwd, title: 't', mode: 'bypassPermissions', sdkSessionId: 'live-1' },
    fakeSlack(() => {}),
    () => {},
    hooks,
  );
  const live = () => harnesses[0];
  const fork = () => harnesses.find((h) => h.spec.newId);
  const settle = async () => void (await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.settleMs + 10));
  return { s, live, fork, settle };
}

describe('Session with the fork compaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    configureShadow({ ...DEFAULT_SHADOW, compactAt: 1_000, idleAt: 1_000 });
  });
  afterEach(() => {
    vi.useRealTimers();
    configureShadow(DEFAULT_SHADOW);
  });

  it('a steer during a text-only answer: no fork after the turn; the harness starting the held-over turn makes the session busy', async () => {
    const { s, live, fork, settle } = await setup();
    await s.send('do it', 'U');
    live().feed(start(5_000));
    live().feed(text('Rivers are'));
    await vi.advanceTimersByTimeAsync(0);
    await s.send('then say BANANA', 'U'); // priority next; no tool boundary is coming
    live().feed(result);
    await settle();
    expect(fork()).toBeUndefined();
    expect(s.isBusy).toBe(false);
    live().feed(requesting); // the harness starts the held-over turn on its own
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isBusy).toBe(true);
    live().feed(start(5_200));
    live().feed(result);
    await settle();
    expect(fork()).toBeDefined(); // nothing held over this time
  });

  it('a command running in the background keeps its harness: no fork until it is done', async () => {
    const { s, live, fork, settle } = await setup();
    const running = (...tasks: object[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
    await s.send('start the server', 'U');
    live().feed(start(5_000));
    live().feed(running({ task_id: 'b1', task_type: 'local_bash' }));
    live().feed(result);
    await settle();
    expect(fork()).toBeUndefined();
    live().feed(running()); // it ended: the harness starts a turn about it
    live().feed(start(5_200));
    live().feed({ ...result, num_turns: 1, origin: { kind: 'task-notification' } });
    await settle();
    expect(fork()).toBeDefined();
  });

  it('a swap replaces the harness, persists the fork id and resets the context count', async () => {
    const { s, live, fork, settle } = await setup();
    await s.send('do it', 'U');
    live().feed(start(5_000));
    live().feed(result);
    await settle();
    const f = fork()!;
    f.feed({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 5_000, post_tokens: 900 } });
    f.feed({ type: 'result', subtype: 'success' });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.info.sdkSessionId).toBe(f.spec.newId);
    expect(live().closed).toBe(true);
    expect(s.statusLine()).toContain('ctx 900');
    await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.idleMs + 1000); // no fork of the compacted conversation
    expect(harnesses).toHaveLength(2);
  });

  it('a new conversation is resumed only once it has begun: before that there is nothing under its id', async () => {
    const turn = { saved: false, over: false, message: async () => 'Write your Doc.' } as unknown as DocTurn;
    const none = { read: async () => {}, before: (t: string) => t, lost() {}, is: 'self', docTurn: () => turn, mayStartAnew: async () => 'yes' };
    const { s, live, fork, settle } = await setup({ start: none as unknown as StartBlockType });
    await s.send('do it', 'U');
    live().feed(start(5_000));
    live().feed(result);
    await settle();
    Object.assign(turn, { saved: true });
    fork()!.feed({ type: 'result', subtype: 'success' });
    await vi.advanceTimersByTimeAsync(0);
    const anew = harnesses.at(-1)!;
    expect([anew.spec.sdkSessionId, s.info.sdkSessionId]).toEqual([undefined, anew.spec.newId]);
    const restart = async () => (harnesses.at(-1)!.close(), await vi.advanceTimersByTimeAsync(0), s.prewarm());
    await restart();
    expect(harnesses).toHaveLength(4);
    expect(harnesses[3]!.spec.sdkSessionId).toBeUndefined();
    harnesses[3]!.feed({ type: 'system', subtype: 'init', session_id: 'begun-1', model: 'm' });
    await vi.advanceTimersByTimeAsync(0);
    await restart();
    expect(harnesses.at(-1)!.spec.sdkSessionId).toBe('begun-1');
  });
});

// The other half of start-block.test.ts: that a message does wait for the read, carries what it brought, and no longer than it may.
describe('Session with the start block', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const withStart = (call: () => Promise<unknown>) =>
    setup({ start: new StartBlock({ api: { call }, session: () => ({ id: 'cs_0000000000000001' }), role: () => undefined }) });

  it('sends a message once Org has answered, behind what it answered', async () => {
    let answer!: (a: object) => void;
    const { s, live } = await withStart(() => new Promise((r) => (answer = r)));
    void s.send('do it', 'U');
    await vi.advanceTimersByTimeAsync(500);
    expect(live()?.sent ?? []).toEqual([]);
    answer({ start: { bot: false, summary: 'Where it stands.' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(live().sent).toHaveLength(1);
    expect(live().sent[0]).toMatch(/Where it stands\..*do it/);
  });

  it('does not hold the message of a thread that is no bot more than a second for an Org that hangs', async () => {
    const answers: Array<Promise<unknown>> = [Promise.resolve({ start: { bot: false, summary: null } })];
    const { s, live } = await withStart(() => answers.shift() ?? new Promise(() => {}));
    void s.send('one', 'U');
    await vi.advanceTimersByTimeAsync(0);
    live().feed(result);
    await vi.advanceTimersByTimeAsync(0);
    void s.send('two', 'U');
    await vi.advanceTimersByTimeAsync(900);
    expect(live().sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(150);
    expect(live().sent).toHaveLength(2);
    expect(live().sent[1]).toContain('two');
  });
});
