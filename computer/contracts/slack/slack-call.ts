// The Slack call a writer's intent names, as a method and its arguments. The
// runner's Segment makes it with its client; a writer elsewhere (the
// platform's, design 029 S4) makes the same call from the same intent, so
// what Slack is sent does not depend on who sends it.

import type { Block, Intent } from './message-writer.js';

/** A message's place in Slack. `threadTs` undefined: top-level (a code channel). */
export interface Target {
  channel: string;
  threadTs?: string;
  recipientUserId: string;
  recipientTeamId?: string;
}

export type MessageMethod = 'chat.startStream' | 'chat.appendStream' | 'chat.stopStream' | 'chat.postMessage' | 'chat.update' | 'chat.delete';
export interface SlackCall<M extends string = string> {
  method: M;
  args: Record<string, unknown>;
}

/** `status`: the session's status a stop carries, decided by the caller when the call is made. */
export function messageCall(t: Target, i: Intent, status?: string): SlackCall<MessageMethod> {
  const blocks = (b: Block[], text = ' ') => ({ text, blocks: b });
  switch (i.op) {
    case 'start':
      // Without thread_ts it streams a top-level message, which Slack allows in code channels.
      return {
        method: 'chat.startStream',
        args: {
          channel: t.channel,
          ...(t.threadTs ? { thread_ts: t.threadTs } : {}),
          recipient_user_id: t.recipientUserId,
          ...(t.recipientTeamId ? { recipient_team_id: t.recipientTeamId } : {}),
          task_display_mode: 'timeline',
          chunks: i.chunks,
        },
      };
    case 'append':
      return { method: 'chat.appendStream', args: { channel: t.channel, ts: i.ts, chunks: i.chunks } };
    case 'stop':
      return {
        method: 'chat.stopStream',
        args: { channel: t.channel, ts: i.ts, ...(i.chunks.length ? { chunks: i.chunks } : {}), ...(i.blocks ? { blocks: i.blocks } : {}), ...(status ? { session_status: status } : {}) },
      };
    case 'post':
      return { method: 'chat.postMessage', args: { channel: t.channel, ...(t.threadTs ? { thread_ts: t.threadTs } : {}), ...blocks(i.blocks, i.text) } };
    case 'update':
      return { method: 'chat.update', args: { channel: t.channel, ts: i.ts, ...blocks(i.blocks, i.text) } };
    case 'delete':
      return { method: 'chat.delete', args: { channel: t.channel, ts: i.ts } };
  }
}

/** A note in the thread, as plain text. */
export const noteCall = (t: Pick<Target, 'channel' | 'threadTs'>, text: string): SlackCall<'chat.postMessage'> => ({
  method: 'chat.postMessage',
  args: { channel: t.channel, ...(t.threadTs ? { thread_ts: t.threadTs } : {}), text },
});

/** The session's status in Slack's agent sessions list. `title`: the session's name; `userId`: who started it. */
export function statusCall(s: { channel: string; threadTs?: string; title: string; userId: string }, status: string): SlackCall<'agents.sessions.setStatus'> {
  return {
    method: 'agents.sessions.setStatus',
    args: { channel_id: s.channel, status, ...(s.threadTs ? { thread_ts: s.threadTs } : {}), title: s.title.slice(0, 200), initiator_user_id: s.userId },
  };
}
