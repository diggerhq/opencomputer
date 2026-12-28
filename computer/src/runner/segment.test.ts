import { describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { Segment } from './segment.js';

/** A Slack client that records chat.* calls in order. */
function recorder(fail: string[] = []) {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const rec = (method: string) => async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    if (fail.includes(method) && args.chunks) throw new Error('stream_closed');
    return { ok: true, ts: '1.1' };
  };
  const client = {
    chat: { startStream: rec('startStream'), appendStream: rec('appendStream'), stopStream: rec('stopStream'), postMessage: rec('postMessage') },
  } as unknown as WebClient;
  return { calls, client };
}
const target = { channel: 'C1', threadTs: '1.0', recipientUserId: 'U1' };

describe('Segment', () => {
  /** A segment whose stream is open, with more text pending. */
  async function streaming(fail: string[] = []) {
    const r = recorder(fail);
    const seg = new Segment(r.client, target);
    seg.text('one');
    await new Promise((res) => setTimeout(res, 20)); // the first flush opens the stream
    seg.text(' two');
    return { ...r, seg };
  }

  it('appends the chunks first when stopStream refuses them', async () => {
    const { calls, seg } = await streaming(['stopStream']);
    expect(await seg.close({ sessionStatus: 'active' })).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['startStream', 'stopStream', 'appendStream', 'stopStream']);
    expect(calls[2].args).toMatchObject({ chunks: [{ type: 'markdown_text', text: ' two' }] });
    expect(calls[3].args.chunks).toBeUndefined();
  });
});

/**
 * A client whose stream Slack ends on `expire()`, as it does about 10 minutes
 * after chat.startStream: later appends fail with message_not_in_streaming_state.
 */
function expiring() {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  let n = 0;
  let open = '';
  const chat = {
    startStream: async (args: Record<string, unknown>) => {
      calls.push({ method: 'startStream', args });
      open = `1.${++n}`;
      return { ok: true, ts: open };
    },
    appendStream: async (args: Record<string, unknown>) => {
      calls.push({ method: 'appendStream', args });
      if (args.ts !== open) throw Object.assign(new Error('An API error occurred'), { data: { ok: false, error: 'message_not_in_streaming_state' } });
      return { ok: true };
    },
    stopStream: async (args: Record<string, unknown>) => (calls.push({ method: 'stopStream', args }), { ok: true }),
    postMessage: async (args: Record<string, unknown>) => (calls.push({ method: 'postMessage', args }), { ok: true, ts: '9.9' }),
  };
  return { calls, client: { chat } as unknown as WebClient, expire: () => (open = '') };
}
const flushed = () => new Promise((r) => setTimeout(r, 700));

describe('Segment after Slack ends the stream', () => {
  it('text after the stream ended still opens a new message, with it', async () => {
    const { calls, client, expire } = expiring();
    const seg = new Segment(client, target);
    seg.text('one');
    await new Promise((r) => setTimeout(r, 20));
    expire();
    seg.text(' two');
    await vi.waitFor(() => expect(calls.map((c) => c.method)).toEqual(['startStream', 'appendStream', 'startStream']), 5000);
    expect(calls[2].args.chunks).toEqual([{ type: 'markdown_text', text: ' two' }]);
  });
});

describe('Segment: startStream refused', () => {
  /** startStream refuses with `code` while `refuse` is set; postMessage and update succeed. */
  function refusing(code: string) {
    const calls: string[] = [];
    let refuse = true;
    const ok = (m: string) => async () => (calls.push(m), { ok: true, ts: '1.1' });
    const client = {
      chat: {
        startStream: async () => {
          calls.push('startStream');
          if (refuse) throw Object.assign(new Error(code), { data: { error: code } });
          return { ok: true, ts: '1.1' };
        },
        appendStream: ok('appendStream'),
        stopStream: ok('stopStream'),
        postMessage: ok('postMessage'),
        update: ok('update'),
      },
    } as unknown as WebClient;
    return { calls, client, allow: () => (refuse = false) };
  }

  it('falls back for that message only: the next one streams again (a turn sent over the API)', async () => {
    const { client, calls, allow } = refusing('invalid_arguments');
    const first = new Segment(client, target);
    first.text('From opc.');
    await first.close();
    expect(calls.slice(0, 2)).toEqual(['startStream', 'postMessage']);
    allow();
    calls.length = 0;
    const next = new Segment(client, target);
    next.text('From Slack.');
    await next.close();
    expect(calls[0]).toBe('startStream');
    expect(calls).not.toContain('postMessage');
  });
});

describe('Slack calls across a close', () => {
  it('extends the same final card even when the id names an Object property', async () => {
    const { calls, client } = recorder();
    const seg = new Segment(client, target);
    const task = { id: '__proto__', title: 'Build', final: true, status: 'complete' as const };
    seg.task({ ...task, details: 'one' });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    seg.task({ ...task, details: 'one two' });
    await seg.close();
    expect(calls.map(({ args }) => args.chunks)).toEqual([
      [{ type: 'task_update', id: task.id, title: task.title, status: task.status, details: 'one' }],
      [{ type: 'task_update', id: task.id, title: task.title, status: task.status, details: ' two' }],
    ]);
  });

  it('discards only after the outstanding start and the final stop, even with a late wake', async () => {
    vi.useFakeTimers();
    try {
      let release!: (v: { ts: string }) => void;
      const start = new Promise<{ ts: string }>((resolve) => (release = resolve));
      const calls: string[] = [];
      const client = { chat: {
        startStream: () => (calls.push('start'), start),
        stopStream: async () => (calls.push('stop'), { ok: true }),
        delete: async () => (calls.push('delete'), { ok: true }),
      } } as unknown as WebClient;
      const seg = new Segment(client, target);
      seg.text('one');
      await vi.advanceTimersByTimeAsync(1);
      seg.text(' two');
      const discarded = seg.discard();
      await vi.advanceTimersByTimeAsync(1201);
      expect(calls).toEqual(['start']);
      release({ ts: '1.1' });
      await discarded;
      await vi.advanceTimersByTimeAsync(1201);
      expect(calls).toEqual(['start', 'stop', 'delete']);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('restores the writer between inputs, including while a refused append is outstanding', async () => {
  const { writer, step, isFull } = await import('../../contracts/slack/message-writer.js');
  let state = writer({ streaming: true, flushMs: 600, gated: false });
  const send = (input: Parameters<typeof step>[1]) => {
    const out = step(state, input);
    state = JSON.parse(JSON.stringify(state));
    return out;
  };
  expect(send({ type: 'text', delta: 'x'.repeat(9000), at: 0 }).wake).toBe(0);
  expect(isFull(state)).toBe(false);
  expect(send({ type: 'wake', at: 1 }).intent?.op).toBe('start');
  send({ type: 'done', ts: '1', at: 2 });
  expect(send({ type: 'text', delta: '\n', at: 3 }).wake).toBe(598);
  expect(isFull(state)).toBe(true);
  expect(send({ type: 'wake', at: 601 }).intent?.op).toBe('append');
  expect(send({ type: 'close', at: 602 }).intent).toBeUndefined();
  expect(send({ type: 'failed', code: 'message_not_in_streaming_state', at: 603 }).intent).toEqual({
    op: 'start', placeholder: false, chunks: [{ type: 'markdown_text', text: '\n' }],
  });
  expect(send({ type: 'done', ts: '2', at: 604 }).intent).toEqual({ op: 'stop', ts: '2', chunks: [] });
  expect(send({ type: 'done', at: 605 }).settled).toBe(true);
  expect(send({ type: 'wake', at: 606 })).toEqual({});
});

it('keeps the 1200 ms edit interval and cancels the wake on close', async () => {
  const { writer, step } = await import('../../contracts/slack/message-writer.js');
  const state = writer({ streaming: false, flushMs: 600, gated: false });
  step(state, { type: 'text', delta: 'one', at: 0 });
  expect(step(state, { type: 'wake', at: 1 }).intent?.op).toBe('post');
  step(state, { type: 'done', ts: '1', at: 2 });
  step(state, { type: 'text', delta: ' two', at: 2 });
  expect(state.due).toBe(1202);
  expect(step(state, { type: 'close', at: 1201 }).intent?.op).toBe('update');
  expect(step(state, { type: 'wake', at: 1202 })).toEqual({});
});

describe('edit mode after a refusal', () => {
  it('a refused opening card waits for the retry interval even though first text would normally go immediately', async () => {
    const { writer, step } = await import('../../contracts/slack/message-writer.js');
    const s = writer({ streaming: false, flushMs: 600, gated: false });
    step(s, { type: 'task', task: { id: 'open', opening: true, status: 'in_progress', title: 'Started' }, at: 0 });
    expect(step(s, { type: 'wake', at: 1 }).intent?.op).toBe('post');
    expect(step(s, { type: 'failed', at: 50 }).wake).toBe(1200);
  });

  it('retries a refused fallback post without needing another delta', async () => {
    const { writer, step } = await import('../../contracts/slack/message-writer.js');
    const s = writer({ streaming: true, flushMs: 600, gated: false });
    step(s, { type: 'text', delta: 'one', at: 0 });
    step(s, { type: 'wake', at: 1 });
    const post = step(s, { type: 'failed', code: 'missing_scope', at: 40 }).intent;
    expect(post?.op).toBe('post');
    expect(step(s, { type: 'failed', at: 80 }).wake).toBe(1200);
    expect(step(s, { type: 'wake', at: 1280 }).intent).toEqual(post);
    expect(step(s, { type: 'done', ts: '1', at: 1320 }).wake).toBeUndefined();
  });

  it('times retries from the response and renders text received in flight exactly once', async () => {
    const { writer, step } = await import('../../contracts/slack/message-writer.js');
    const s = writer({ streaming: false, flushMs: 600, gated: false });
    step(s, { type: 'text', delta: 'one', at: 0 });
    step(s, { type: 'wake', at: 1 });
    step(s, { type: 'text', delta: ' two', at: 2 });
    expect(step(s, { type: 'failed', at: 100 }).wake).toBe(1200);
    expect(step(s, { type: 'wake', at: 1300 }).intent).toMatchObject({ op: 'post', blocks: [{ text: 'one two' }] });
    step(s, { type: 'text', delta: ' three', at: 1350 });
    expect(step(s, { type: 'done', ts: '1', at: 1400 }).wake).toBe(1200);
    expect(step(s, { type: 'wake', at: 2600 }).intent?.op).toBe('update');
    step(s, { type: 'text', delta: ' four', at: 2650 });
    expect(step(s, { type: 'failed', at: 2700 }).wake).toBe(1200);
    expect(step(s, { type: 'wake', at: 3900 }).intent).toMatchObject({ op: 'update', ts: '1', blocks: [{ text: 'one two three four' }] });
    expect(step(s, { type: 'done', at: 4000 }).wake).toBeUndefined();
    expect(step(s, { type: 'text', delta: ' ', at: 6000 }).wake).toBe(0);
    expect(step(s, { type: 'wake', at: 6001 }).intent).toBeUndefined();
    expect(step(s, { type: 'text', delta: 'five', at: 6002 }).wake).toBe(0);
  });
});

it('counts the filtered block sent to Slack, including a tail released without another model delta', async () => {
  const { TextTrail, joined } = await import('./text-source.js');
  const { textSources } = await import('./surface-meter.js');
  const trail = new TextTrail();
  const { client, calls } = recorder();
  const seg = new Segment(client, target);
  trail.began('b');
  trail.heard({ id: 'b', delta: 'the', at: 10 }, 'block');
  trail.heard({ id: 'b', delta: ' quick', at: 43 }, 'block');
  trail.heard({ id: 'b', delta: ' brown', at: 77 }, 'block');
  const first = trail.release(3)!;
  expect(first.first).toEqual({ at: 10, offset: 0, item: 'block' });
  expect(first.last).toEqual({ at: 77, offset: 3, item: 'block' });
  seg.text('the', first);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const tail = ' quick brown';
  const suffix = trail.release(tail.length)!;
  expect(suffix.made).toBeUndefined(); // no new delta to time
  seg.text(tail, suffix);
  await seg.close();
  const shown = calls.flatMap(({ args }) => (args.chunks ?? []) as { type: string; text?: string }[]).filter((c) => c.type === 'markdown_text').map((c) => c.text).join('');
  expect(shown).toBe('the quick brown');
  expect(textSources.get(calls[0]!.args)?.last.offset).toBe(3);
  expect(textSources.get(calls.at(-1)!.args)).toMatchObject({ first: { offset: 3 }, last: { offset: shown.length, at: 77 } });
  trail.began('b');
  trail.heard({ id: 'b', delta: '😀' }, 'next');
  const next = trail.release(2)!;
  expect(next.last.offset).toBe(2);
  expect(joined(suffix, next)).toMatchObject({ made: next.made, first: { item: 'block', at: next.first.at }, last: next.last });
});
