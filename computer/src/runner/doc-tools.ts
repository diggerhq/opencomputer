// The Doc tools (design 026 6.3, 8.1): read and edit the Doc of the caller's
// top-level thread. The caller names itself (`/work/threads/{sid}/doc`, and
// `doc.save {sid}`); Org keys the Doc by the top-level thread, so a thread
// under it reads and edits that same Doc. A track's own session on a server
// from before threads had parents reads and saves through its track instead.
//
// Invariants: an edit is saved on the revision last read here, so a Doc that
// moved since is read again, never overwritten; a change to a person's lines
// comes back `proposed` and is told as that, not retried.

import { z } from 'zod';
import { CloudError } from './cloud.js';
import type { StartBlock } from './start-block.js';
import { tool, type CalvinTool, type ToolCall } from './tool.js';
import { answer, explain, keyOf, mutate, type Work } from './work.js';

export const DOC_READ = 'doc_read';
export const DOC_EDIT = 'doc_edit';

export interface Doc {
  rev: number;
  text: string;
  spans: Array<{ from: number; to: number; by: string }>;
  /** Whose Doc it is, as `doc.save` names it. */
  of: { sid: string } | { tid: string };
}

/** The Doc of `w`'s thread, as Org has it now. */
export async function fetchDoc(w: Work): Promise<Doc> {
  const s = w.session();
  let of: Doc['of'] = { sid: s.id };
  let r: { doc?: { rev?: unknown; text?: unknown; spans?: unknown } } | null;
  try {
    r = await w.api.call('GET', `/work/threads/${s.id}/doc`);
  } catch (e) {
    // A server that keys Docs by track (before 026): a track's own session still has its Doc there.
    if (!(e instanceof CloudError && e.status === 404 && s.role?.name === 'track')) throw e;
    of = { tid: s.role.trackId };
    r = await w.api.call('GET', `/work/tracks/${s.role.trackId}/doc`);
  }
  const row = r?.doc;
  if (!row) throw new Error('the API answered no Doc for this thread');
  return { rev: Number(row.rev), text: String(row.text ?? ''), spans: Array.isArray(row.spans) ? (row.spans as Doc['spans']) : [], of };
}

/** `text` with `old`, which must be in it once, made `next`; an empty `old` puts `next` at the end. */
export function edited(text: string, old: string, next: string): string {
  if (old === '') return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${next}`;
  const count = text.split(old).length - 1;
  if (count !== 1) throw new Error(count ? `\`old\` occurs ${count} times; give more of the text around it` : '`old` is not in the Doc as last read; doc_read it again');
  return text.replace(old, () => next);
}

/** Saves `text` over `d`; the Doc as it is then. Refused when someone else saved since `d` was read. */
export async function saveDoc(w: Work, d: Doc, text: string, call?: ToolCall): Promise<Doc> {
  const r = await mutate(w, 'doc.save', { ...d.of, baseRev: d.rev, text }, { key: keyOf(call) });
  return { ...d, rev: Number(r?.value?.rev ?? d.rev + 1), text };
}

export function docTools(w: Work, start?: StartBlock): CalvinTool[] {
  let doc: Doc | undefined;
  const tools = [
    tool(DOC_READ, 'Read the Doc of the thing this thread belongs to (its top-level thread): its text, and which lines a person wrote. Read it before doc_edit.', {}, () =>
      answer('could not read the Doc', async () => {
        const d = (doc = await fetchDoc(w));
        start?.docRead(d.rev);
        const theirs = d.spans.map((s) => `lines ${s.from}-${s.to} by ${s.by}`).join('; ');
        return [`Revision ${d.rev}.${theirs ? ` Written by a person (a change to these is proposed to them, not made): ${theirs}.` : ''}`, '---', d.text].join('\n');
      }),
    ),
    tool(
      DOC_EDIT,
      'Edit the Doc: replace `old`, which must occur exactly once in the text doc_read returned, with `new`. A change to lines a person wrote is proposed to them instead of made. A bot\'s Doc is written by the bot\'s own thread and the person alone; a published bot\'s own thread proposes every change to its owner.',
      { old: z.string().describe('The text to replace; empty to append `new` at the end'), new: z.string() },
      ({ old, new: next }, call) =>
        answer('Doc not edited', async () => {
          const d = doc ?? (await fetchDoc(w));
          const text = edited(d.text, old, next);
          try {
            doc = await saveDoc(w, d, text, call);
            const knew = start?.docSaved(d.rev, doc.rev) ?? true;
            return `Saved revision ${doc.rev}.${knew ? '' : ' Someone else had changed the Doc since you last read it, and their change is in it too: doc_read it.'}`;
          } catch (e) {
            doc = undefined; // whatever was refused, the next edit starts from a fresh read
            if (e instanceof CloudError && e.reason === 'proposed') return 'Not made yet: the change is proposed to a person, and applies when they accept. Do not retry it.';
            if (e instanceof CloudError && e.code === 'conflict') throw new Error('the Doc changed since you read it; doc_read it again, then edit');
            return explain({ doc_read_only: 'only the bot\'s own thread and the person write its Doc. What is said in a conversation of the bot reaches that thread by itself; from any other thread, tell_thread it what belongs there' })(e);
          }
        }),
    ),
  ];
  return tools as CalvinTool[];
}
