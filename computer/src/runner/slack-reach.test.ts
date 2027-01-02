import { describe, expect, it } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { Segment } from './segment.js';
import { type Gone, GONE_AFTER, reaching } from './slack-reach.js';

const slackError = (error: string) => Object.assign(new Error(`An API error occurred: ${error}`), { data: { ok: false, error } });

/** A Slack client that refuses with `refuse()`'s code (none: succeeds) and records what reached it. */
function slack(refuse: () => string | undefined) {
  const sent: { method: string; channel?: unknown }[] = [];
  const call = (method: string) => async (args: Record<string, unknown>) => {
    sent.push({ method, channel: args.channel ?? args.channel_id });
    const code = refuse();
    if (code) throw slackError(code);
    return { ok: true, ts: '1.1' };
  };
  const client = {
    chat: {
      startStream: call('chat.startStream'),
      appendStream: call('chat.appendStream'),
      stopStream: call('chat.stopStream'),
      postMessage: call('chat.postMessage'),
    },
    agents: { sessions: { setStatus: call('agents.sessions.setStatus') } },
    users: { info: call('users.info') },
    conversations: { info: call('conversations.info') },
  } as unknown as WebClient;
  return { sent, client };
}

describe('a thread Slack says is gone', () => {
  it('a message to a deleted channel stops after three refusals; the turn still closes, and the latch is reported once', async () => {
    const { sent, client } = slack(() => 'channel_not_found');
    const gone: Gone[] = [];
    const r = reaching(client, 'C1', (g) => gone.push(g));
    const seg = new Segment(r.client, { channel: 'C1', threadTs: '1.0', recipientUserId: 'U1' });
    seg.text('an answer nobody in Slack will see');
    await new Promise((res) => setTimeout(res, 4000)); // before: a re-post every 1.2 s for as long as the message is open
    await seg.close({ sessionStatus: 'active' });
    await r.client.agents.sessions.setStatus({ channel_id: 'C1', thread_ts: '1.0', status: 'active' } as never).catch(() => {});
    expect(sent.length).toBe(GONE_AFTER);
    expect(gone).toEqual([{ code: 'channel_not_found', method: expect.any(String), calls: GONE_AFTER }]);
  }, 10_000);

  it('a refusal the caller sees once latched is the one Slack gave', async () => {
    const { client } = slack(() => 'is_archived');
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < GONE_AFTER; i++) await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
    await expect(r.client.chat.postMessage({ channel: 'C1', text: 'x' })).rejects.toMatchObject({ data: { error: 'is_archived' } });
  });

  it('errors that can heal never latch: rate limits, Slack failures, refused arguments, a missing thread', async () => {
    for (const code of ['ratelimited', 'internal_error', 'fatal_error', 'invalid_arguments', 'missing_scope', 'msg_too_long', 'thread_not_found']) {
      const { sent, client } = slack(() => code);
      const r = reaching(client, 'C1', () => {});
      for (let i = 0; i < GONE_AFTER + 2; i++) await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
      expect([code, sent.length, r.gone()]).toEqual([code, GONE_AFTER + 2, undefined]);
    }
  });

  it('another channel being gone (a link the agent reads) does not stop the thread', async () => {
    const { sent, client } = slack(() => 'channel_not_found');
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < GONE_AFTER + 1; i++) await r.client.conversations.info({ channel: 'C9' }).catch(() => {});
    expect([sent.length, r.gone()]).toEqual([GONE_AFTER + 1, undefined]);
  });

  it('a gone channel stops only calls to it: names and other channels still go out', async () => {
    let refusing = true;
    const { sent, client } = slack(() => (refusing ? 'channel_not_found' : undefined));
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < GONE_AFTER; i++) await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
    refusing = false;
    await r.client.users.info({ user: 'U2' });
    await r.client.conversations.info({ channel: 'C9' });
    await expect(r.client.chat.postMessage({ channel: 'C1', text: 'x' })).rejects.toMatchObject({ data: { error: 'channel_not_found' } });
    expect(sent.slice(GONE_AFTER).map((c) => c.method)).toEqual(['users.info', 'conversations.info']);
  });

  it("a success elsewhere does not reset the channel's count", async () => {
    const { sent, client } = slack(() => (sent.at(-1)?.channel === 'C1' ? 'channel_not_found' : undefined));
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < GONE_AFTER; i++) {
      await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
      await r.client.users.info({ user: 'U2' });
    }
    expect(r.gone()?.code).toBe('channel_not_found');
  });

  it('a revoked token latches whatever the call', async () => {
    const { sent, client } = slack(() => 'token_revoked');
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < GONE_AFTER + 2; i++) await r.client.conversations.info({ channel: 'C9' }).catch(() => {});
    expect([sent.length, r.gone()?.code]).toEqual([GONE_AFTER, 'token_revoked']);
  });

  it('a success between refusals starts the count again', async () => {
    let n = 0;
    const { sent, client } = slack(() => (++n % 3 === 0 ? undefined : 'channel_not_found'));
    const r = reaching(client, 'C1', () => {});
    for (let i = 0; i < 9; i++) await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
    expect([sent.length, r.gone()]).toEqual([9, undefined]);
  });

  it('a message from the thread opens it again', async () => {
    let refusing = true;
    const { sent, client } = slack(() => (refusing ? 'not_in_channel' : undefined));
    const reported: Gone[] = [];
    const r = reaching(client, 'C1', (g) => reported.push(g));
    for (let i = 0; i < GONE_AFTER + 1; i++) await r.client.chat.postMessage({ channel: 'C1', text: 'x' }).catch(() => {});
    refusing = false; // someone invited the bot back and wrote in the thread
    r.heard();
    await r.client.chat.postMessage({ channel: 'C1', text: 'x' });
    expect([sent.length, r.gone(), reported.length]).toEqual([GONE_AFTER + 1, undefined, 1]);
  });
});
