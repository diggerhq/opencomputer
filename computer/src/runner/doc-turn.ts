// The Doc turn of a bot's renewal (design 028 5.4): in a fork of the
// session that is about to be cleared, one turn in which the bot writes
// its Doc, from which the next session goes on (start-block.ts). What it
// is told is most of what is kept (work 210, experiment A).
//
// Invariants:
// - it can write the Doc and do nothing else. Every other tool is refused when
//   it is called, and still listed: another list would cost the prompt cache of
//   the whole session;
// - it writes once: the first save ends it, and TRIES refused ones do too;
// - what is over the size, or drops a person's lines, is refused here, in
//   words. Org would make the latter a proposal to someone who is not there;
// - a published bot's write is always a proposal to its owner: the first ends it,
//   not saved, so the session is compacted and what the Doc lacks is not lost.

import { DOC_EDIT, DOC_READ, type Doc, edited, fetchDoc, saveDoc } from './doc-tools.js';
import { CloudError } from './cloud.js';
import type { CalvinTool, ToolCall, ToolResult } from './tool.js';
import { answer, said, type Work } from './work.js';

/** What the start block carries of a Doc: Org's `START_DOC_MAX`. */
const DOC_MAX = 24_000;
const TRIES = 3;
/** Calls of other tools after which it is not going to write. */
const STRAYS = 8;
/** `old` for the whole Doc. */
const ALL = '*';

const OTHER = 'Not now: this session is about to end, and only the Doc can be written. Write it with doc_edit.';

export class DocTurn {
  saved = false;
  /** Its write was made an offer to the Doc's owner: over, and the Doc as it was. */
  proposed = false;
  private refused = 0;
  private strays = 0;
  private doc?: Doc;

  constructor(private readonly work: Work) {}

  /** Nothing more will come of it. */
  get over(): boolean {
    return this.saved || this.refused >= TRIES || this.strays >= STRAYS;
  }

  /** What the fork is told, with the Doc as it is now. */
  async message(): Promise<string> {
    const doc = (this.doc = await fetchDoc(this.work));
    const theirs = personsLines(doc);
    return [
      `This session is about to end. You carry on in a new one that has only your Doc, the list of the threads beneath you that are not Done, and the last 20 messages. Bring the Doc up to date now. It is at most ${DOC_MAX} characters. Write only the Doc; do not reply to anyone, and use no other tool.`,
      "Go through the session from its start, one thing a person said at a time, and for each ask what of it still holds. The Doc holds:",
      [
        "- Standing instructions and preferences, in the person's own words, and whose where there are several people, with any limits or exceptions.",
        '- What they corrected: the value that holds now, and that the earlier one was wrong.',
        '- Decisions, each with its reason, who made it and when; and what was considered and turned down.',
        '- People: who they are, what they own, what each said or asked for that matters.',
        '- What is under way, what is open, who waits on whom, and dates.',
        '- Facts found by work that would be slow to find again, with exact names, numbers, paths and links.',
      ].join('\n'),
      'Exact figures and names over description. Leave out what the list of threads shows, and what can be read again in a file or a thread, but say which. What the Doc already holds, revise: change what has changed, keep what still holds even if this session did not mention it, and drop only what is finished and will not be asked about.',
      `Write it with one call of doc_edit: \`old\` is \`${ALL}\` and \`new\` is the whole new Doc, which replaces all of it. Make the call even when little has changed.`,
      ...(theirs.length ? [`These lines the person wrote; they stay exactly as they are, in this order:\n---\n${theirs.join('\n---\n')}\n---`] : []),
      doc.text.trim() ? `The Doc now:\n---\n${doc.text}\n---` : 'The Doc is empty now.',
    ].join('\n\n');
  }

  /** Whether the fork may call `tool`, by Claude Code's name for it; ToolSearch loads the Doc tools' schemas. */
  allows(tool: string): boolean {
    const ok = ['ToolSearch', `mcp__calvin__${DOC_READ}`, `mcp__calvin__${DOC_EDIT}`].includes(tool);
    if (!ok) this.strays++;
    return ok;
  }

  readonly refusal = OTHER;

  /** `t` as the fork has it: the Doc tools write here, any other does nothing. */
  readonly limit = (t: CalvinTool): CalvinTool => ({
    ...t,
    handler:
      t.name === DOC_READ
        ? () => answer('could not read the Doc', async () => (this.doc = await fetchDoc(this.work)).text || 'The Doc is empty.')
        : t.name === DOC_EDIT
          ? (args, call) => this.edit(args as { old: string; new: string }, call)
          : async () => said(OTHER, true),
  });

  private edit({ old, new: next }: { old: string; new: string }, call?: ToolCall): Promise<ToolResult> {
    return answer('Doc not written', async () => {
      if (this.over) throw new Error(this.saved ? 'it is written already; end now' : 'no more tries; end now');
      try {
        const doc = (this.doc ??= await fetchDoc(this.work));
        const text = old === ALL ? next : edited(doc.text, old, next);
        if (!text.trim()) throw new Error('that would leave the Doc empty');
        if (text.length > DOC_MAX) throw new Error(`that is ${text.length} characters, ${text.length - DOC_MAX} over the ${DOC_MAX} it may have. Cut what matters least and write it again`);
        const gone = dropped(doc, text);
        if (gone !== undefined) throw new Error(`the person wrote these lines, and they must stay exactly as they are, together and in their order:\n---\n${gone}\n---`);
        this.doc = await saveDoc(this.work, doc, text, call);
        this.saved = true;
        return 'Saved. End now, with no reply.';
      } catch (e) {
        this.proposed = e instanceof CloudError && e.reason === 'proposed';
        this.refused = this.proposed ? TRIES : this.refused + 1;
        if (!(e instanceof CloudError && e.code === 'conflict')) throw e;
        this.doc = await fetchDoc(this.work);
        throw new Error(`the Doc was changed meanwhile. Take the change in and write it again. The Doc now:\n---\n${this.doc.text}\n---`);
      }
    });
  }
}

const isPerson = (by: string): boolean => by.startsWith('user:');

/** The lines each person's span holds, in order. */
function personsLines({ text, spans }: Doc): string[] {
  const lines = text.split('\n');
  return spans.filter((s) => isPerson(s.by)).sort((a, b) => a.from - b.from).map((s) => lines.slice(s.from, s.to).join('\n'));
}

/** The first of a person's lines that `text` no longer has, together and in order, as Org judges it (mutations/doc.ts `relocate`). */
function dropped(doc: Doc, text: string): string | undefined {
  const after = text.split('\n');
  let from = 0;
  for (const block of personsLines(doc)) {
    const want = block.split('\n');
    let at = from;
    while (at + want.length <= after.length && !want.every((l, i) => after[at + i] === l)) at++;
    if (at + want.length > after.length) return block;
    from = at + want.length;
  }
  return undefined;
}
