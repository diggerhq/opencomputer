// What a conversation starts from (design 028 5.1): the role note
// (role-notes.ts), and for a bot, whose conversation is renewed again and
// again, also what it goes on from: the summary above its text box, its Doc,
// and what is open beneath it. All of it comes from one read of Org, made
// before each message that starts a turn, which is also how the runner learns
// that its thread is a bot, or no longer one.
//
// Invariants:
// - a harness conversation has the block before its first message, and again
//   with the first message after a compaction, which may have summarised it
//   away. It is given from the read made for that message, never an older one;
// - a message is never lost to the read, nor held long: a thread that is not
//   a bot waits THREAD_MS at most and is told nothing of a failure; a bot
//   waits BOT_MS and is told, and the block stays owed. A thread not known yet
//   waits as a bot does once, and after that as a thread, until Org answers;
// - a conversation that is new, though its thread is not, is given the last
//   messages of the one before it too (earlier.ts), also where the thread was a
//   bot when it was cleared and is none now; not after a compaction, which
//   summarised them;
// - a bot is told once of a Doc changed outside this conversation (by a person,
//   or by itself in a renewal that was dropped), never of its edit in it; how
//   much of the Doc and of the threads it starts from is Org's to say;
// - what is written here is in what the model reads only, inside BLOCK, so it
//   is never taken for the person's words (harness/title.ts).

import { z } from 'zod';
import { log } from '../log.js';
import { CloudError } from './cloud.js';
import { DocTurn } from './doc-turn.js';
import { Page } from './page.js';
import { listRow, type Listed } from './reach-tools.js';
import { BOT_NOTE, BOT_TURNED, inBlock, noteText, TURNED } from './role-notes.js';
import type { Work } from './work.js';

const LISTED = z.object({ id: z.string(), needs: z.array(z.object({})).nullish(), schedules: z.array(z.object({ when: z.object({ type: z.string() }) })).nullish() });
/** A thread as Org lists it, checked for what `listRow` cannot do without. */
const row = z.custom<Listed>((t) => LISTED.safeParse(t).success);

/** `GET /work/threads/{sid}/start`. An answer of another shape is no answer. */
const START = z.discriminatedUnion('bot', [
  z.object({ bot: z.literal(false), summary: z.string().nullable() }),
  z.object({
    bot: z.literal(true),
    summary: z.string().nullable(),
    at: z.string(),
    /** `text`: its beginning, of `length` characters. `by`: who saved it last. */
    doc: z.object({ rev: z.number(), by: z.string().nullable(), text: z.string(), length: z.number() }),
    /** The bot, then those beneath it, what it may have to act on first; `open`: how many there are, listed or not. */
    threads: z.array(row),
    open: z.number(),
  }),
]);
type Start = z.infer<typeof START>;

class OtherShape extends Error {}
/** A refusal: a server from before the route, or one that does not know the thread. */
const refused = (e: unknown): boolean => e instanceof CloudError && e.status < 500 && e.status !== 429;

const THREAD_MS = 1000;
const BOT_MS = 10_000;
/** One try within them. */
const TRY_MS = 4000;
const AGAIN_MS = 300;

const UNLOADED = 'Your Doc and what is open beneath you could not be loaded just now. Read the Doc with doc_read, and list_work, before you rely on what you remember.';
const UNKNOWN = `If this thread is a bot, ${UNLOADED[0]!.toLowerCase()}${UNLOADED.slice(1)}`;
const CHANGED = 'Your Doc was changed since you last read it, and not in this conversation. Read it with doc_read before you answer from it or edit it.';
const ANEW = 'You start this conversation anew: of what was said in it before, you have the messages below and nothing else. If this thread has a Doc, more may be in it (doc_read).';
const NOW_BOT = 'This thread was made a bot. What follows replaces what you were told about this session when it started.';
const NOT_BOT = 'This thread is not a bot any more. What follows replaces what you were told about it.';

export class StartBlock {
  /** Org's answer for the message on its way in, used once; undefined when there is none. */
  private got?: Start;
  /** Whether the thread is a bot, as last known. */
  private bot?: boolean;
  /** A read got no answer since the last that did. */
  private failing = false;
  /** Whose note is in the conversation. */
  private told?: 'thread' | 'bot';
  /** The Doc's revision the conversation knows. */
  private seen = 0;
  /** That message's read got no answer, and it matters. */
  private missed = false;
  /** The harness conversation is a new one, and has not been told what came before it. */
  private anew = false;
  private reading?: Promise<void>;
  /** The summary above its text box, which the same read says. */
  readonly page: Page;

  constructor(
    private readonly work: Work,
    private readonly ms = { thread: THREAD_MS, bot: BOT_MS, try: TRY_MS, again: AGAIN_MS },
  ) {
    this.page = new Page(work);
  }

  /** The conversation has nothing of the block: a harness started, or it was compacted. `anew`: nor of anything else said in it. */
  lost(anew = false): void {
    this.told = undefined;
    this.anew ||= anew;
  }

  /** Before a bot's conversation is cleared: the turn that writes its Doc. None for any other thread, as last known: `stillBot` says for sure. */
  docTurn(): DocTurn | undefined {
    return (this.told ? this.told === 'bot' : this.bot) ? new DocTurn(this.work) : undefined;
  }

  /** Whether the thread is a bot at this moment; not when Org does not say. A read of its own: a message on its way in has another. */
  async stillBot(): Promise<boolean> {
    return this.fetch(this.ms.try).then((s) => s.bot, () => false);
  }

  /** Asks Org, for a message on its way in. Never fails. One for a running turn (`steer`) asks only when the block is owed. */
  read(steer: boolean): Promise<void> {
    if (this.actor || (steer && this.told)) return Promise.resolve();
    return (this.reading ??= this.ask().finally(() => (this.reading = undefined)));
  }

  /** `text` as the model reads it, behind what it has yet to be told. `aside`: said to someone else, so nothing is asked of it. `earlier`: the messages before it. */
  before(text: string, aside: boolean, earlier: () => string = () => ''): string {
    // A person's actor is told its own (actor.ts); a harness's own command (`/compact`) stays as typed.
    if (this.actor) return text;
    const typed = text.startsWith('/');
    const owed = typed && this.told ? '' : this.owed(earlier);
    (this.got = undefined), (this.missed = false);
    return [owed, aside || typed ? '' : (this.told ?? (this.bot ? 'bot' : 'thread')) === 'bot' ? BOT_TURNED : TURNED, text].filter(Boolean).join('\n\n');
  }

  /** The bot read its Doc. */
  docRead(rev: number): void {
    this.seen = rev;
  }

  /** The agent changed its Doc from `base` to `rev`. Whether it knew `base`: a bot edits from the block, and a person may have edited since. */
  docSaved(base: number, rev: number): boolean {
    const knew = this.told !== 'bot' || this.seen === base;
    this.seen = rev;
    return knew;
  }

  private get actor(): boolean {
    return this.work.role()?.name === 'actor';
  }

  /** What the conversation is yet to be told; empty when nothing. */
  private owed(earlier: () => string): string {
    const { got, told } = this;
    if (!told && (got ? got.bot : this.bot)) return this.asBot(got, earlier);
    if (!told) return this.asThread(earlier);
    if (got && got.bot !== (told === 'bot')) return got.bot ? this.asBot(got, earlier, NOW_BOT) : `${inBlock(NOT_BOT)}\n\n${this.asThread(earlier)}`;
    if (told === 'thread') return '';
    if (this.missed) return inBlock(UNLOADED);
    if (!got?.bot || got.doc.rev === this.seen) return '';
    this.seen = got.doc.rev;
    return inBlock(CHANGED);
  }

  private asThread(earlier: () => string): string {
    const before = this.anew ? earlier() : '';
    (this.told = 'thread'), (this.anew = false);
    const note = `${noteText(!!this.work.session().slackThread)}${this.page.note()}`;
    const more = [this.missed ? UNKNOWN : '', ...(before ? [ANEW, before] : [])].filter(Boolean);
    return more.length ? `${note}\n\n${inBlock(...more)}` : note;
  }

  private asBot(got: Start | undefined, earlier: () => string, first = ''): string {
    const before = this.anew ? earlier() : '';
    this.anew = false;
    if (!got?.bot) return inBlock(BOT_NOTE, UNLOADED, before); // owed still
    this.told = 'bot';
    this.seen = got.doc.rev;
    return inBlock(first, BOT_NOTE, this.page.note().trim(), docText(got.doc), clockText(got, this.work.session().id), threadsText(got, this.work.session().id), before);
  }

  private async fetch(ms: number): Promise<Start> {
    const answer = await within(ms, this.work.api.call('GET', `/work/threads/${this.work.session().id}/start`));
    const start = START.safeParse(answer?.start);
    if (!start.success) throw new OtherShape('an answer of another shape');
    return start.data;
  }

  private async ask(): Promise<void> {
    this.got = undefined;
    const from = Date.now();
    const patient = this.bot ?? !this.failing;
    const left = () => (patient ? this.ms.bot : this.ms.thread) - (Date.now() - from);
    let why: unknown;
    do {
      try {
        this.got = await this.fetch(Math.min(this.ms.try, left()));
        this.bot = this.got.bot;
        this.page.stands(this.got.summary);
        this.missed = this.failing = false;
        return;
      } catch (e) {
        why = e;
        if (refused(e) || e instanceof OtherShape) break; // asked again, it would say the same
        await new Promise((r) => setTimeout(r, Math.max(0, Math.min(this.ms.again, left()))));
      }
    } while (patient && left() > 0);
    this.failing = true;
    this.missed = this.bot ?? !refused(why);
    log.warn(`start block not read in ${Date.now() - from} ms`, (why as Error)?.message ?? why);
  }
}

/** `p`, or a failure after `ms`; the key it asks for first has a limit of its own, longer than a message can wait. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function docText({ rev, text, length }: Extract<Start, { bot: true }>['doc']): string {
  if (!text.trim()) return 'Your Doc is empty.';
  const more = length > text.length ? `\n---\nThat is the first ${text.length} characters of ${length}: read the rest with doc_read, and make it shorter.` : '\n---';
  return `Your Doc, revision ${rev}:\n---\n${text}${more}`;
}

/** What wakes it. Its schedules themselves are on its line in the list of threads. */
function clockText({ threads }: Extract<Start, { bot: true }>, me: string): string {
  const set = threads.find((t) => t.id === me)?.schedules?.some((s) => s.status === 'active');
  return `${
    set ? 'What wakes you: a message, a thread directly beneath you that stops, and your schedules, listed with you below.' : 'You have no schedule that will run: only a message, or a thread directly beneath you that stops, wakes you.'
  } If nothing does for a day, OpenComputer does, and then after longer and longer, up to a week.`;
}

function threadsText({ threads, open, at }: Extract<Start, { bot: true }>, me: string): string {
  const when = `${at.slice(0, 16).replace('T', ' ')} UTC`;
  const head = open ? `You and the threads beneath you that are not Done, ${open} in all, as they stood at ${when}:` : `No thread is open beneath you, as of ${when}. You:`;
  const more = open + 1 - threads.length;
  return [head, ...threads.map((t) => listRow(t, me)), ...(more > 0 ? [`and ${more} more, not listed here`] : [])].join('\n');
}
