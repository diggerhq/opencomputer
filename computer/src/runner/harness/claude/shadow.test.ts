import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompactionFact } from '../../compaction.js';
import type { DocTurn } from '../../doc-turn.js';
import type { Role } from '../../start-block.js';
import type { HarnessSpec } from './process.js';
import type { Inbox } from './inbox.js';
import { DEFAULT_SHADOW, ShadowCompaction, type ShadowState, shadowDue } from './shadow.js';

const deleted: string[] = [];
let deleteFails: Error | undefined;
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<object>()),
  deleteSession: async (id: string) => {
    if (deleteFails) throw deleteFails;
    deleted.push(id);
  },
}));
vi.mock('../../../log.js', () => ({ log: { info: () => {}, warn: (...a: unknown[]) => void warned.push(a.join(' ')), error: () => {} } }));
const warned: string[] = [];

const NOW = 10 * 60 * 60_000;
const state = (over: Partial<ShadowState> = {}): ShadowState => ({
  kind: 'turn',
  ctxTokens: 130_000,
  busy: false,
  promptOpen: false,
  background: false,
  attempts: [],
  now: NOW,
  ...over,
});

describe('shadowDue', () => {
  it('never while anything is going on', () => {
    expect(shadowDue(DEFAULT_SHADOW, state({ busy: true }))).toMatchObject({ why: 'busy' });
    expect(shadowDue(DEFAULT_SHADOW, state({ promptOpen: true }))).toMatchObject({ why: 'prompt' });
    expect(shadowDue(DEFAULT_SHADOW, state({ background: true }))).toMatchObject({ why: 'background' });
  });
});

/** A Query whose messages the test feeds. */
function fakeQuery() {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  const q = {
    interrupted: 0,
    closed: () => closed,
    feed(m: unknown) {
      queue.push(m);
      wake?.();
    },
    async next(): Promise<IteratorResult<unknown>> {
      while (!queue.length && !closed) await new Promise<void>((r) => (wake = r));
      return closed ? { done: true, value: undefined } : { done: false, value: queue.shift() };
    },
    async interrupt() {
      q.interrupted++;
    },
    close() {
      closed = true;
      wake?.();
    },
    initializationResult: async () => {
      if (startFails) throw startFails;
    },
  };
  return q;
}
let startFails: Error | undefined;
/** The harness does not even spawn. */
let throws = false;

/** A bot's Doc turn; the test says when the Doc is written. */
const docTurn = () => ({ saved: false, over: false, proposed: false, message: async () => 'Write your Doc.' });

/** What Org says when it is asked, just before the new session. */
let may: 'yes' | 'no' | 'later' = 'yes';

function setup(turn?: ReturnType<typeof docTurn>, is: Role = turn ? 'self' : 'thread') {
  const facts: CompactionFact[] = [];
  const statuses: string[] = [];
  const forks: { inbox: Inbox; extra: Partial<HarnessSpec>; q: ReturnType<typeof fakeQuery>; only?: DocTurn }[] = [];
  const adopted: string[] = [];
  const adoptedCtx: number[] = [];
  const anews: boolean[] = [];
  const host = {
    info: { cwd: '/w', sdkSessionId: 'live-1' },
    isBusy: false,
    openPrompt: undefined as string | undefined,
    background: false,
    startedAt: undefined as number | undefined,
    hooks: { turns: { compacted: (f: CompactionFact) => void facts.push(f) }, start: { is, docTurn: () => turn as unknown as DocTurn | undefined, mayStartAnew: async () => may } },
    harness(inbox: Inbox, extra: Partial<HarnessSpec>, only?: DocTurn) {
      if (throws) throw new Error('no such folder');
      const q = fakeQuery();
      forks.push({ inbox, extra, q, only });
      return q as unknown as Query;
    },
    adopt(_q: Query, _inbox: Inbox, id: string, ctx: number, anew: boolean) {
      anews.push(anew);
      adopted.push(id);
      adoptedCtx.push(ctx);
      host.info.sdkSessionId = id;
    },
    setStatus: (s: string) => void statuses.push(s),
  };
  const shadow = new ShadowCompaction(
    host,
    () => ({ ...DEFAULT_SHADOW, settleMs: 10, deleteAfterMs: [5, 50] }),
    () => Date.now(),
  );
  const started = async (settle = true) => {
    shadow.turnEnded(130_000, settle);
    await vi.advanceTimersByTimeAsync(10);
    return forks.at(-1)!;
  };
  return { host, shadow, facts, statuses, forks, adopted, adoptedCtx, anews, started };
}

const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 130_000, post_tokens: 9_000 } };
const summary = { type: 'user', message: { content: 'This session is being continued from a previous conversation… summary' } };
const done = { type: 'result', subtype: 'success' };

describe('ShadowCompaction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    deleted.length = 0;
    warned.length = 0;
    deleteFails = undefined;
    startFails = undefined;
    throws = false;
    may = 'yes';
  });
  afterEach(() => vi.useRealTimers());

  it('forks the conversation, compacts it, and swaps it in when nothing arrived', async () => {
    const t = setup();
    const f = await t.started();
    expect(f.extra.newId).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.extra.deny?.()).toBe(true); // permissions denied while it runs
    expect(t.statuses).toEqual(['processing']);
    f.q.feed(boundary);
    f.q.feed(summary);
    f.q.feed(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.adopted).toEqual([f.extra.newId]);
    expect(f.extra.deny?.()).toBe(false); // the swapped-in harness asks as usual
    expect(f.q.closed()).toBe(false);
    expect(t.statuses).toEqual(['processing', 'active']);
    expect(t.facts).toEqual([
      expect.objectContaining({
        trigger: 'shadow',
        outcome: 'swapped',
        reason: 'turn',
        before_tokens: 130_000,
        post_tokens: 9_000,
        summary_chars: summary.message.content.length,
      }),
    ]);
    expect(deleted).toEqual([]);
  });

  it('reads past the empty result of a command left unfinished to its own', async () => {
    const t = setup();
    const f = await t.started();
    f.q.feed({ type: 'result', subtype: 'success', result: '', num_turns: 0, origin: { kind: 'task-notification' } });
    f.q.feed(boundary);
    f.q.feed(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.adopted).toEqual([f.extra.newId]);
  });

  it('a harness that cannot be started is a failed attempt, not one that goes on for ever', async () => {
    const t = setup();
    throws = true;
    t.shadow.turnEnded(130_000);
    await vi.advanceTimersByTimeAsync(10);
    expect([t.shadow.running, t.statuses.at(-1)]).toEqual([false, 'active']);
    expect(t.facts).toEqual([expect.objectContaining({ outcome: 'failed', error_code: 'exited' })]);
  });

  it('background work holds the fork, said once, and it starts when the work ended without a turn', async () => {
    const t = setup();
    t.host.background = true;
    t.shadow.turnEnded(130_000);
    await vi.advanceTimersByTimeAsync(3 * DEFAULT_SHADOW.recheckMs + 10);
    expect(t.forks).toHaveLength(0);
    expect(t.facts).toEqual([expect.objectContaining({ outcome: 'skipped', reason: 'background', before_tokens: 130_000 })]);
    t.host.background = false;
    await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.recheckMs);
    expect(t.forks).toHaveLength(1);
    t.host.background = true; // begun while the fork ran: a swap would end it
    t.forks[0].q.feed(boundary);
    t.forks[0].q.feed(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.adopted).toEqual([]);
  });

  it('a turn that took a message mid-way arms no settle trigger (the harness may hold it over); idle still runs', async () => {
    const t = setup();
    await t.started(false);
    expect(t.forks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.idleMs);
    expect(t.forks).toHaveLength(1);
  });

  it('a message first: the fork is interrupted, closed, deleted, never adopted', async () => {
    const t = setup();
    const f = await t.started();
    f.q.feed(boundary);
    t.shadow.cancel(); // Session.send, synchronously before its first await
    f.q.feed(done);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.adopted).toEqual([]);
    expect(f.q.interrupted).toBe(1);
    expect(f.q.closed()).toBe(true);
    expect(deleted).toEqual([f.extra.newId, f.extra.newId]); // once at close, once past the process's kill deadline
    expect(t.facts).toEqual([expect.objectContaining({ outcome: 'discarded', between_turns: true })]);
    expect(t.statuses).toEqual(['processing']); // the arriving turn owns the status now
  });

  it('never swaps under a running turn or an open prompt', async () => {
    const t = setup();
    const f = await t.started();
    t.host.openPrompt = 'p1'; // a background agent asked something
    f.q.feed(boundary);
    f.q.feed(done);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.adopted).toEqual([]);
    expect(deleted).toContain(f.extra.newId);
    expect(t.facts).toEqual([expect.objectContaining({ outcome: 'discarded' })]);
  });

  describe("a bot's renewal", () => {
    const tick = () => vi.advanceTimersByTimeAsync(0);

    it('writes the Doc in a fork that may do nothing else, then goes on in a new conversation', async () => {
      const turn = docTurn();
      const t = setup(turn);
      const f = await t.started();
      expect(f.only).toBe(turn);
      turn.saved = turn.over = true;
      f.q.feed({ type: 'user' }); // the write's result: nothing after it is waited for
      await tick();
      const [, next] = t.forks;
      expect([f.q.closed(), next!.only, next!.q.closed()]).toEqual([true, undefined, false]);
      expect('sdkSessionId' in next!.extra && next!.extra.sdkSessionId).toBe(undefined); // resumes nothing
      expect([t.adopted, t.anews, t.adoptedCtx]).toEqual([[next!.extra.newId], [true], [0]]);
      expect(next!.extra.newId).not.toBe(f.extra.newId);
      expect(t.facts).toEqual([expect.objectContaining({ trigger: 'renewal', outcome: 'swapped' })]);
      await vi.advanceTimersByTimeAsync(100);
      expect(new Set(deleted)).toEqual(new Set([f.extra.newId])); // never the one it goes on in
    });

    it("compacts, and reports no failure, when the Doc's change was offered to its owner, as a published bot's always is", async () => {
      const turn = docTurn();
      const t = setup(turn);
      const f = await t.started();
      turn.proposed = turn.over = true;
      f.q.feed({ type: 'user' });
      await tick();
      const [, fork] = t.forks;
      expect([f.q.closed(), fork!.only]).toEqual([true, undefined]);
      fork!.q.feed(boundary);
      fork!.q.feed(done);
      await tick();
      expect([t.adopted, t.anews]).toEqual([[fork!.extra.newId], [false]]);
      expect(t.facts).toEqual([expect.objectContaining({ trigger: 'renewal', outcome: 'proposed' }), expect.objectContaining({ trigger: 'shadow', outcome: 'swapped' })]);
      expect(t.facts[0]).not.toHaveProperty('error_type');
    });

    it('compacts instead when the Doc was not written', async () => {
      const t = setup(docTurn());
      const f = await t.started();
      f.q.feed(done); // ended without a write
      await tick();
      const [, fork] = t.forks;
      expect([f.q.closed(), fork!.only]).toEqual([true, undefined]);
      fork!.q.feed(boundary);
      fork!.q.feed(done);
      await tick();
      expect([t.adopted, t.anews]).toEqual([[fork!.extra.newId], [false]]);
      expect(t.facts).toEqual([expect.objectContaining({ trigger: 'renewal', outcome: 'failed', error_code: 'doc_not_written' }), expect.objectContaining({ trigger: 'shadow', outcome: 'swapped' })]);
    });

    it('when idle needs growth since the conversation started, which begins near the threshold every other thread has', async () => {
      const idles = async (ctx: number, startedAt?: number, turn: ReturnType<typeof docTurn> | undefined = docTurn()) => {
        const t = setup(turn);
        t.host.startedAt = startedAt;
        t.shadow.turnEnded(ctx);
        await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.idleMs + 10);
        return t.forks.length;
      };
      expect([await idles(80_000, 58_000), await idles(90_000, 58_000)]).toEqual([0, 1]);
      expect([await idles(88_000), await idles(92_000)]).toEqual([0, 1]); // started in an earlier process: taken as 60,000
    });

    it('compacts when the thread turns out to be a bot no more', async () => {
      const turn = docTurn();
      const t = setup(turn);
      const f = await t.started();
      may = 'no';
      turn.saved = turn.over = true;
      f.q.feed({ type: 'user' });
      await tick();
      const [, fork] = t.forks;
      expect('sdkSessionId' in fork!.extra).toBe(false); // a fork of the conversation, not a new one
      fork!.q.feed(boundary);
      fork!.q.feed(done);
      await tick();
      expect([t.adopted, t.anews]).toEqual([[fork!.extra.newId], [false]]);
    });

    it('a message during either part leaves the conversation as it was', async () => {
      const t = setup(docTurn());
      const f = await t.started();
      t.shadow.cancel();
      await vi.advanceTimersByTimeAsync(100);
      expect([f.q.closed(), t.forks.length, t.adopted]).toEqual([true, 1, []]);
      expect(t.facts).toEqual([expect.objectContaining({ outcome: 'discarded' })]);

      const turn = docTurn();
      const u = setup(turn);
      const g = await u.started();
      turn.saved = turn.over = true;
      g.q.feed({ type: 'user' });
      u.host.isBusy = true; // a turn began while the new one started
      await tick();
      expect([u.adopted, u.forks[1]!.q.closed()]).toEqual([[], true]);
    });

    it('a new conversation that does not start leaves the old one in place', async () => {
      const turn = docTurn();
      const t = setup(turn);
      const f = await t.started();
      startFails = new Error('spawn');
      turn.saved = turn.over = true;
      f.q.feed({ type: 'user' });
      await tick();
      expect(t.adopted).toEqual([]);
      expect(t.facts).toEqual([expect.objectContaining({ trigger: 'renewal', outcome: 'failed' })]);
      expect(t.statuses.at(-1)).toBe('active');
    });

    it("renews a bot's conversation without a turn for the Doc, and only once the bot was told what was said in it", async () => {
      const t = setup(undefined, 'conversation');
      may = 'later';
      t.shadow.turnEnded(130_000, true);
      await vi.advanceTimersByTimeAsync(10 + 10 * DEFAULT_SHADOW.recheckMs); // more often than the attempts an hour has
      expect([t.forks.length, t.statuses]).toEqual([0, []]);
      may = 'yes';
      await vi.advanceTimersByTimeAsync(DEFAULT_SHADOW.recheckMs);
      expect(t.forks).toHaveLength(1);
      expect([t.forks[0]!.only, t.adopted, t.anews]).toEqual([undefined, [t.forks[0]!.extra.newId], [true]]);
      expect(t.facts).toEqual([expect.objectContaining({ trigger: 'renewal', outcome: 'swapped' })]);
    });

    it("a message while Org is asked leaves a bot's conversation as it was, and one that is none any more is compacted", async () => {
      const t = setup(undefined, 'conversation');
      let answer!: (m: typeof may) => void;
      t.host.hooks.start.mayStartAnew = () => new Promise((r) => (answer = r));
      t.shadow.turnEnded(130_000, true);
      await vi.advanceTimersByTimeAsync(10);
      t.shadow.cancel();
      answer('yes');
      await vi.advanceTimersByTimeAsync(100);
      expect(t.forks).toHaveLength(0);

      may = 'no';
      const u = setup(undefined, 'conversation');
      const f = await u.started();
      expect('sdkSessionId' in f.extra).toBe(false); // a fork of the session, not a new one
    });
  });
});
