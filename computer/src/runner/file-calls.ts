// What Slack is sent for a shared file, from its log entry as stored (design
// 022 8.1): the item function for `attachment.shared`, as `cardCalls` is for
// `card.posted`. SlackThread.upload makes its two calls from it, so a file's
// record and what Slack shows cannot drift; the bytes go to the upload URL
// between them.

import type { SharedData } from './api/files.js';

export interface SlackCall {
  method: string;
  args: Record<string, unknown>;
}

/** What of a shared file Slack's calls carry: the record's fields, by their names in the log. */
export type SlackFile = Pick<SharedData, 'caption' | 'title' | 'alt'> & { attachment: { name: string; bytes: number } };

/**
 * Slack's two calls for `s`: the upload URL asked for, then the file shared into the thread under `fileId` (Slack's,
 * from the first call's answer).
 */
export function fileCalls(s: SlackFile, target: { channel: string; threadTs?: string }, fileId: string): [SlackCall, SlackCall] {
  return [
    { method: 'files.getUploadURLExternal', args: { filename: s.attachment.name, length: s.attachment.bytes, ...(s.alt ? { alt_text: s.alt } : {}) } },
    {
      method: 'files.completeUploadExternal',
      args: {
        files: [{ id: fileId, title: s.title ?? s.attachment.name }],
        channel_id: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        ...(s.caption ? { initial_comment: s.caption } : {}),
      },
    },
  ];
}
