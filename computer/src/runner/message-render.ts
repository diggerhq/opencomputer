// How a message's items read in Slack: a card as a task_update chunk of a
// stream, the whole message as markdown when it is edited instead, and where
// a text may be cut. Pure; message-writer.ts decides when each is sent.
//
// A task_update replaces a card's title and status but *appends* its details
// and output. So while a card is live everything that changes (details, timer,
// output summary) rides in the title; details and output are sent once the
// card is final, and later only as an extension of what was already sent.

import type { AnyChunk } from '@slack/types';
import type { Item, Shown, Task, TaskStatus } from './message-writer.js';

// A task id must never name an inherited property, even after a JSON round trip.
export const taskKey = (id: string) => `task:${id}`;

export const clip = (s: string | undefined, n: number) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s);

/** A card as a chunk. `sent`: per card, what the message already shows of it, kept up here. */
export function taskChunk(t: Task, sent: Shown): AnyChunk[] {
  const id = t.id;
  const line = (x?: string) => x?.replace(/\s+/g, ' ').trim();
  if (!t.final) {
    const title = [t.title, t.details, t.elapsed, line(t.output)].filter(Boolean).join(' · ');
    return [{ type: 'task_update', id, title: clip(title, 250)!, status: t.status }];
  }
  const prev = sent[taskKey(id)] ?? { details: '', output: '' };
  const details = clip(t.details, 250) ?? '';
  const output = clip(t.output, 250) ?? '';
  // Only extend what is shown; a changed text can't be taken back.
  const more = (was: string, now: string) => (now.startsWith(was) ? now.slice(was.length) : '');
  const dd = more(prev.details, details);
  const od = more(prev.output, output);
  sent[taskKey(id)] = { details: prev.details + dd, output: prev.output + od };
  return [{ type: 'task_update', id, title: clip(t.title, 250)!, status: t.status, ...(dd ? { details: dd } : {}), ...(od ? { output: od } : {}) }];
}

const ICON: Record<TaskStatus, string> = {
  pending: '◻️',
  in_progress: '⏳',
  complete: '✅',
  error: '❌',
};

/** The whole message as markdown, for a message that is edited and not streamed. */
export function renderMarkdown(items: Item[]): string {
  return items
    .map((i) => {
      if (i.kind === 'text') return i.text.trim();
      const t = i.task;
      let s = `${ICON[t.status]} \`${t.title}\``;
      const d = [t.details, t.elapsed].filter(Boolean).join(' · ');
      if (d) s += `  _${d}_`;
      if (t.output) s += '\n```\n' + clip(t.output, 400) + '\n```';
      return s;
    })
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The text ends at a line break and outside a code fence, so a message can end
 * here. Fences open with three or more backticks or tildes and close with at
 * least as many of the same character (CommonMark), so a ```` block may quote
 * ``` lines without closing.
 */
export function atBreak(text: string): boolean {
  if (!text.endsWith('\n')) return false;
  let open: { ch: string; n: number } | undefined;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    const ch = m[1][0];
    const n = m[1].length;
    if (!open) open = { ch, n };
    else if (ch === open.ch && n >= open.n) open = undefined;
  }
  return !open;
}
