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
