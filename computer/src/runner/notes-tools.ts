// notes_read and notes_edit (design 025 section 8.10): an area's notes, which
// every session of the area reads and only the area's session edits. An edit
// replaces text that occurs once in the notes as last read, and is saved
// against the revision read.
//
// Invariants: a change to lines a person wrote is never made here: Org turns
// it into an ask, and the result says not to retry; whatever was refused, the
// next edit starts from a fresh read; the notes are others' writing and are
// answered inside a data block.

import { z } from 'zod';
import { CloudError } from './cloud.js';
import type { Notes } from './org.js';
import { asPart, EVERY, type Parts } from './part.js';
import { tool, type CalvinTool } from './tool.js';
import { keyOf } from './work.js';
import { block, cut } from './wrap.js';

const MAX_NOTES_CHARS = 60_000;

export function notesTools(p: Parts): CalvinTool[] {
  let last: { areaId: string; notes: Notes } | undefined;
  const read = async (areaId: string): Promise<Notes> => {
    const notes = await p.org.notes(areaId);
    last = { areaId, notes };
    return notes;
  };
  const tools = [
    tool('notes_read', "Read your area's notes: what its sessions keep between conversations. Answers the text, its revision, and which lines a person wrote.", {}, () =>
      asPart(p, 'notes_read', EVERY, 'could not read the notes', async (spec) => {
        const n = await read(spec.areaId);
        const theirs = n.spans.map((s) => `lines ${s.from}-${s.to}`).join('; ');
        return [
          `Revision ${n.rev}.${theirs ? ` Written by a person (a change to these becomes an ask, it is not made): ${theirs}.` : ''}`,
          block('data', cut(n.text, MAX_NOTES_CHARS) || '[the notes are empty]', { what: 'notes of the area' }),
        ].join('\n');
      }),
    ),
    tool(
      'notes_edit',
      "For an area's session: edit the area's notes. Replaces `old`, which must occur exactly once in the text notes_read returned, with `new`; an empty `old` appends. A change to lines a person wrote is put to them as an ask instead of made.",
      { old: z.string().describe('The text to replace; empty to append `new` at the end'), new: z.string() },
      ({ old, new: next }, call) =>
        asPart(p, 'notes_edit', ['area'], 'notes not edited', async (spec) => {
          const n = last?.areaId === spec.areaId ? last.notes : await read(spec.areaId);
          const count = old === '' ? 1 : n.text.split(old).length - 1;
          if (count !== 1) throw new Error(count ? `\`old\` occurs ${count} times; give more of the text around it` : '`old` is not in the notes as last read; notes_read them again');
          const text = old === '' ? `${n.text}${n.text && !n.text.endsWith('\n') ? '\n' : ''}${next}` : n.text.replace(old, () => next);
          try {
            const r = await p.org.saveNotes(spec.areaId, { baseRev: n.rev, text }, keyOf(call));
            const rev = Number(r.rev ?? n.rev + 1);
            last = { areaId: spec.areaId, notes: { ...n, rev, text } };
            return `Saved revision ${rev}.`;
          } catch (e) {
            last = undefined;
            if (e instanceof CloudError && e.reason === 'asked') return "These are a person's lines: the change was not made. It became an ask to them and applies if they take it. Do not retry it.";
            if (e instanceof CloudError && e.code === 'conflict') throw new Error('the notes changed since you read them; notes_read them again, then edit');
            throw e;
          }
        }),
    ),
  ];
  return tools as CalvinTool[];
}
