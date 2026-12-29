import { describe, expect, it } from 'vitest';
import { type Block, type Input, type Intent, type Out, step, type Task, type Writer, writer } from '../../contracts/slack/message-writer.js';

// Whatever happens to a call, the thread ends holding each word once, in order, and each card's end.
// Slack here keeps its rules for a stream: no edit while it runs, no append or stop after it ended.

type Message = { text: string; cards: Record<string, string>; blocks: number; live: boolean };
type Fate = 'ok' | 'lost' | 'dropped' | 'refused' | 'earlier' | 'expired';

class Slack {
  messages: Message[] = [];
  expired = false;

  make(i: Extract<Intent, { op: 'start' | 'post' }>, fate: Fate): Input {
    if (fate === 'refused') return { type: 'failed', code: i.op === 'start' ? 'internal_error' : 'channel_not_found', at: 0 };
    const m: Message = { text: '', cards: {}, blocks: 0, live: i.op === 'start' };
    this.messages.push(m);
    // An earlier try landed with less than is asked now.
    if (fate !== 'earlier') this.write(m, i);
    return { type: 'done', ts: String(this.messages.length), ...(fate === 'earlier' ? { earlier: true } : {}), at: 0 };
  }

  change(i: Extract<Intent, { ts: string }>, fate: Fate): Input {
    const m = this.messages[Number(i.ts) - 1]!;
    if (i.op === 'update') {
      if (m.live) throw new Error('streaming_state_conflict');
      Object.assign(m, { text: '', cards: {}, blocks: 0 });
      this.write(m, i);
      return { type: 'done', at: 0 };
    }
    if (i.op === 'delete') throw new Error('not asked for');
    if (fate === 'dropped') return { type: 'unknown', at: 0 };
    if (fate === 'expired') {
      this.expired = true;
      m.live = false;
    }
    if (!m.live) return { type: 'failed', code: 'message_not_in_streaming_state', at: 0 };
    if (fate === 'refused' && i.op === 'stop' && i.chunks.length) return { type: 'failed', code: 'internal_error', at: 0 };
    this.write(m, i);
    if (i.op === 'stop') m.live = false;
    return { type: fate === 'lost' ? 'unknown' : 'done', at: 0 };
  }

  private write(m: Message, i: { chunks?: { type: string }[]; blocks?: Block[] }) {
    for (const c of (i.chunks ?? []) as { type: string; text?: string; id?: string; status?: string }[]) {
      if (c.type === 'markdown_text') m.text += c.text;
      else m.cards[c.id!] = c.status!;
    }
    for (const b of (i.blocks ?? []) as { type: string; text?: string }[]) {
      if (b.type !== 'markdown') m.blocks += 1;
      else {
        m.text += b.text;
        for (const [, icon, id] of b.text!.matchAll(/(⏳|✅) `(c\d+)`/gu)) m.cards[id!] = icon === '✅' ? 'complete' : 'in_progress';
      }
    }
  }
}

const card = (n: number, done: boolean): Task => ({ id: `c${n}`, title: `c${n}`, status: done ? 'complete' : 'in_progress', ...(done ? { final: true } : {}) }) as Task;

function play(seed: number, fates: Fate[]) {
  let x = seed;
  const random = (n: number) => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) >>> 8) % n;
  const slack = new Slack();
  let state: Writer = writer({ streaming: true, flushMs: 600, gated: false });
  let at = 0;
  let out: Intent | undefined;
  let wake: number | undefined;
  let settled: boolean | undefined;
  const trace: string[] = [];
  const feed = (input: Input) => {
    const o: Out = step(state, { ...input, at });
    state = JSON.parse(JSON.stringify(state)); // it may be stored between any two inputs
    if (o.intent) {
      if (out) throw new Error('two calls out');
      out = o.intent;
    }
    if (o.wake !== undefined) wake = at + o.wake;
    if (state.due === undefined) wake = undefined;
    if (o.settled !== undefined) settled = o.settled;
  };
  const answer = () => {
    const i = out!;
    const fate = fates[random(fates.length)]!;
    trace.push(`${i.op}:${fate}`);
    const reply = i.op === 'start' || i.op === 'post' ? slack.make(i, i.op === 'post' && fate === 'refused' ? 'ok' : fate) : slack.change(i, fate);
    out = undefined;
    feed(reply);
  };
  const words: string[] = [];
  const open = new Set<number>();
  for (let n = 0; n < 30; n++) {
    at += random(400);
    const what = random(5);
    if (what < 2) {
      words.push(`w${n}`);
      feed({ type: 'text', delta: `w${n} `, at });
    } else if (what === 2) {
      const done = [...open][0];
      if (done !== undefined && random(2)) {
        open.delete(done);
        feed({ type: 'task', task: card(done, true), at });
      } else {
        open.add(n);
        feed({ type: 'task', task: card(n, false), at });
      }
    } else if (what === 3 && out) answer();
    if (wake !== undefined && at >= wake) {
      wake = undefined;
      feed({ type: 'wake', at });
    }
  }
  for (const n of open) feed({ type: 'task', task: card(n, true), at });
  feed({ type: 'close', blocks: [{ type: 'context' }], at });
  for (let n = 0; out && n < 50; n++) answer();
  return { slack, words, settled, trace: trace.join(' ') };
}

it.each<[string, Fate[]]>([
  ['answers lost', ['ok', 'ok', 'lost', 'dropped']],
  ['a create found with less in it', ['ok', 'earlier', 'lost']],
  ['streams ended by Slack', ['ok', 'ok', 'expired']],
  ['everything', ['ok', 'ok', 'ok', 'lost', 'dropped', 'earlier', 'expired', 'refused']],
])('ends with each word once: %s', (_name, fates) => {
  for (let seed = 1; seed <= 500; seed++) {
    const { slack, words, settled, trace } = play(seed, fates);
    const at = `seed ${seed}: ${trace}`;
    expect(slack.messages.map((m) => m.text).join(' ').match(/w\d+/g) ?? [], at).toEqual(words);
    const cards = slack.messages.reduce<Record<string, string>>((all, m) => Object.assign(all, m.cards), {});
    expect(Object.values(cards).filter((s) => s !== 'complete'), at).toEqual([]);
    expect(slack.messages.some((m) => m.live), at).toBe(false);
    expect(settled, at).toBeDefined();
    const blocks = slack.messages.reduce((n, m) => n + m.blocks, 0);
    if (slack.expired) expect(blocks, at).toBeLessThanOrEqual(1);
    else expect(blocks, at).toBe(1);
  }
});

it('a driver that finds a stream open and does not know what it holds has the message written whole', () => {
  const s = writer({ streaming: true, flushMs: 600, gated: false });
  step(s, { type: 'text', delta: 'one', at: 0 });
  step(s, { type: 'wake', at: 0 });
  step(s, { type: 'done', ts: '1', at: 1 });
  expect(step(s, { type: 'unknown', at: 2 }).intent).toEqual({ op: 'stop', ts: '1', chunks: [] });
  expect(step(s, { type: 'done', at: 3 }).intent).toEqual({ op: 'update', ts: '1', blocks: [{ type: 'markdown', text: 'one' }] });
});

it('posts only the tail when Slack ends a stream and refuses its replacement', () => {
  const s = writer({ streaming: true, flushMs: 0, gated: false });
  step(s, { type: 'text', at: 0, delta: 'first ' });
  expect(step(s, { type: 'wake', at: 0 }).intent?.op).toBe('start');
  step(s, { type: 'done', at: 1, ts: '1' });
  step(s, { type: 'text', at: 2, delta: 'tail' });
  expect(step(s, { type: 'wake', at: 2 }).intent?.op).toBe('append');
  expect(step(s, { type: 'failed', at: 3, code: 'message_not_in_streaming_state' }).intent?.op).toBe('start');
  expect(step(s, { type: 'failed', at: 4, code: 'missing_scope' }).intent).toMatchObject({ op: 'post', blocks: [{ text: 'tail' }] });
});

describe("a message's first text", () => {
  const task = (status: Task['status']): Task => ({ id: 't1', title: 'Run', status, ...(status === 'complete' ? { final: true } : {}) });
  /** A card shown at 0 and settled at 1000, both written. */
  const afterCard = () => {
    const s = writer({ streaming: true, flushMs: 600, gated: false });
    step(s, { type: 'task', task: task('in_progress'), at: 0 });
    expect(step(s, { type: 'wake', at: 0 }).intent?.op).toBe('start');
    step(s, { type: 'done', ts: '1', at: 5 });
    expect(step(s, { type: 'task', task: task('complete'), at: 1000 }).wake).toBe(0);
    expect(step(s, { type: 'wake', at: 1000 }).intent?.op).toBe('append');
    step(s, { type: 'done', at: 1005 });
    return s;
  };

  it('leaves on the event behind a card, and what follows keeps the cadence', () => {
    const s = afterCard();
    expect(step(s, { type: 'text', delta: 'one ', at: 1010 }).wake).toBe(0);
    expect(step(s, { type: 'wake', at: 1010 }).intent).toEqual({ op: 'append', ts: '1', chunks: [{ type: 'markdown_text', text: 'one ' }] });
    step(s, { type: 'done', at: 1015 });
    expect(step(s, { type: 'text', delta: 'two ', at: 1020 }).wake).toBe(590);
    expect(step(s, { type: 'text', delta: 'three', at: 1100 }).wake).toBeUndefined();
    expect(step(s, { type: 'wake', at: 1610 }).intent).toMatchObject({ op: 'append', chunks: [{ text: 'two three' }] });
  });

  it('brings forward a wake that a card armed', () => {
    const s = afterCard();
    expect(step(s, { type: 'task', task: { ...task('complete'), output: 'ok' }, at: 1100 }).wake).toBe(500);
    expect(step(s, { type: 'text', delta: 'one', at: 1200 }).wake).toBe(0);
    expect(s.due).toBe(1200);
    expect(step(s, { type: 'wake', at: 1200 }).intent).toMatchObject({ op: 'append', chunks: [{ type: 'task_update' }, { type: 'markdown_text', text: 'one' }] });
  });

  it('is one write with the opening card it settles, and the next text waits', () => {
    const s = writer({ streaming: true, flushMs: 600, gated: false });
    step(s, { type: 'task', task: { ...task('in_progress'), opening: true }, at: 0 });
    step(s, { type: 'wake', at: 0 });
    step(s, { type: 'done', ts: '1', at: 5 });
    expect(step(s, { type: 'task', task: { ...task('complete'), opening: true }, at: 1000 }).wake).toBe(0);
    expect(step(s, { type: 'text', delta: 'one', at: 1000 }).wake).toBeUndefined();
    expect(step(s, { type: 'wake', at: 1000 }).intent?.op).toBe('append');
    step(s, { type: 'done', at: 1005 });
    expect(step(s, { type: 'text', delta: ' two', at: 1080 }).wake).toBe(520);
  });

  it('goes as soon as the call that is out has landed', () => {
    const s = writer({ streaming: true, flushMs: 600, gated: false });
    step(s, { type: 'task', task: task('in_progress'), at: 0 });
    step(s, { type: 'wake', at: 0 });
    step(s, { type: 'done', ts: '1', at: 5 });
    step(s, { type: 'task', task: task('complete'), at: 1000 });
    step(s, { type: 'wake', at: 1000 });
    expect(step(s, { type: 'text', delta: 'one', at: 1002 }).wake).toBeUndefined(); // the card's append is still out
    expect(step(s, { type: 'done', at: 1030 }).wake).toBe(0);
    expect(step(s, { type: 'wake', at: 1030 }).intent).toMatchObject({ op: 'append', chunks: [{ text: 'one' }] });
  });

  it.each([true, false])('consumes first text queued behind a held gate (streaming %s)', (streaming) => {
    const s = writer({ streaming, flushMs: 600, gated: true });
    step(s, { type: 'task', task: task('in_progress'), at: 0 });
    step(s, { type: 'wake', at: 0 });
    expect(step(s, { type: 'text', delta: '', at: 1 }).wake).toBeUndefined();
    step(s, { type: 'text', delta: 'one', at: 2 });
    expect(step(s, { type: 'release', show: true, at: 10 }).intent?.op).toBe(streaming ? 'start' : 'post');
    step(s, { type: 'done', ts: '1', at: 15 });
    expect(step(s, { type: 'text', delta: ' two', at: 20 }).wake).toBe(streaming ? 590 : 1195);
  });

  it('does not accelerate a second text block after the stream restarts with the first', () => {
    const s = afterCard();
    step(s, { type: 'task', task: { ...task('complete'), output: 'ok' }, at: 1600 });
    step(s, { type: 'wake', at: 1600 });
    step(s, { type: 'text', delta: 'one', at: 1601 });
    expect(step(s, { type: 'failed', code: 'message_not_in_streaming_state', at: 1610 }).intent?.op).toBe('start');
    step(s, { type: 'done', ts: '2', at: 1615 });
    expect(step(s, { type: 'task', task: { ...task('complete'), id: 't2' }, at: 1620 }).wake).toBe(580);
    expect(step(s, { type: 'text', delta: ' two', at: 1621 }).wake).toBeUndefined();
  });

  it('spends the first-text wake once when a refused card falls back to an edit', () => {
    const s = writer({ streaming: true, flushMs: 600, gated: false });
    step(s, { type: 'task', task: task('in_progress'), at: 0 });
    step(s, { type: 'wake', at: 0 });
    step(s, { type: 'text', delta: 'one', at: 10 });
    expect(step(s, { type: 'failed', code: 'missing_scope', at: 15 }).intent?.op).toBe('post');
    step(s, { type: 'done', ts: '1', at: 20 });
    expect(step(s, { type: 'text', delta: ' two', at: 30 }).wake).toBe(1190);
    step(s, { type: 'task', task: { ...task('in_progress'), opening: true, id: 'late' }, at: 40 });
    expect(step(s, { type: 'text', delta: ' three', at: 50 }).wake).toBeUndefined();
    expect(s.due).toBe(1220);
  });
});
