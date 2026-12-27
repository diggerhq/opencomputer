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
//   a bot waits THREAD_MS at most and is told nothing of a failure; a bot, or
//   a thread not known yet, waits BOT_MS and is told, and the block stays owed;
// - a bot is told of a Doc that changed once per change, and only when it was
//   not its own edit;
// - what is written here is in what the model reads only, inside BLOCK, so it
//   is never taken for the person's words (harness/title.ts).

import { log } from '../log.js';
import { CloudError } from './cloud.js';
import { Page } from './page.js';
import { listRow, type Listed } from './reach-tools.js';
import { BOT_NOTE, inBlock, noteText, TURNED } from './role-notes.js';
import type { Work } from './work.js';

/** `GET /work/threads/{sid}/start`. */
type Start = { bot: false; summary: string | null } | { bot: true; summary: string | null; doc: { rev: number; text: string }; threads: Listed[] };

const THREAD_MS = 1000;
const BOT_MS = 10_000;
/** One try within them. */
const TRY_MS = 4000;
const AGAIN_MS = 300;
/** The Doc as the block carries it: what is beyond is read with doc_read. */
export const DOC_MAX = 24_000;
/** The threads beneath it, in characters. */
const THREADS_MAX = 12_000;
/** The order they are listed in: what the bot may have to act on first. */
const ORDER = ['needs_you', 'finished', 'working'];

const UNLOADED = 'Your Doc and what is open beneath you could not be loaded just now. Read the Doc with doc_read, and list_work, before you rely on what you remember.';
const UNKNOWN = `If this thread is a bot, ${UNLOADED[0]!.toLowerCase()}${UNLOADED.slice(1)}`;
const CHANGED = 'Your Doc was changed since you last read it, not by you. Read it with doc_read before you answer from it or edit it.';
const NOW_BOT = 'This thread was made a bot. What follows replaces what you were told about this session when it started.';
const NOT_BOT = 'This thread is not a bot any more. What follows replaces what you were told about it.';

export class StartBlock {
  /** Org's answer for the message on its way in, used once; undefined when there is none. */
  private got?: Start;
  /** Whether the thread is a bot, as last known. */
  private bot?: boolean;
  /** Whose note is in the conversation. */
  private told?: 'thread' | 'bot';
  /** The Doc's revision the conversation knows. */
  private seen = 0;
  /** That message's read got no answer, and it matters. */
  private missed = false;
  private reading?: Promise<void>;
  /** The summary above its text box, which the same read says. */
  readonly page: Page;

  constructor(
    private readonly work: Work,
    private readonly ms = { thread: THREAD_MS, bot: BOT_MS, try: TRY_MS, again: AGAIN_MS },
  ) {
    this.page = new Page(work);
  }

  /** The conversation has nothing of the block: a harness started, or it was compacted. */
  lost(): void {
    this.told = undefined;
  }

  /** Asks Org, for a message on its way in. Never fails. One for a running turn (`steer`) asks only when the block is owed. */
  read(steer: boolean): Promise<void> {
    if (this.actor || (steer && this.told)) return Promise.resolve();
    return (this.reading ??= this.ask().finally(() => (this.reading = undefined)));
  }

  /** `text` as the model reads it, behind what it has yet to be told. `aside`: said to someone else, so nothing is asked of it. */
  before(text: string, aside: boolean): string {
    // A person's actor is told its own (actor.ts); a harness's own command (`/compact`) stays as typed.
    if (this.actor) return text;
    const typed = text.startsWith('/');
    const owed = typed && this.told ? '' : this.owed();
    (this.got = undefined), (this.missed = false);
    return [owed, aside || typed ? '' : TURNED, text].filter(Boolean).join('\n\n');
  }

  /** The bot read its Doc. */
  docRead(rev: number): void {
    this.seen = rev;
  }

  /** The bot changed its Doc from `base` to `rev`: it knows the new one if it knew the old. */
  docSaved(base: number, rev: number): void {
    if (this.seen === base) this.seen = rev;
  }

  private get actor(): boolean {
    return this.work.role()?.name === 'actor';
  }

  /** What the conversation is yet to be told; empty when nothing. */
  private owed(): string {
    const { got, told } = this;
    if (!told && (got ? got.bot : this.bot)) return this.asBot(got);
    if (!told) return this.asThread();
    if (got && got.bot !== (told === 'bot')) return got.bot ? this.asBot(got, NOW_BOT) : `${inBlock(NOT_BOT)}\n\n${this.asThread()}`;
    if (told === 'thread') return '';
    if (this.missed) return inBlock(UNLOADED);
    if (!got?.bot || got.doc.rev === this.seen) return '';
    this.seen = got.doc.rev;
    return inBlock(CHANGED);
  }

  private asThread(): string {
    this.told = 'thread';
    const note = `${noteText(!!this.work.session().slackThread)}${this.page.note()}`;
    return this.missed ? `${note}\n\n${inBlock(UNKNOWN)}` : note;
  }

  private asBot(got: Start | undefined, first = ''): string {
    if (!got?.bot) return inBlock(BOT_NOTE, UNLOADED); // owed still
    this.told = 'bot';
    this.seen = got.doc.rev;
    return inBlock(first, BOT_NOTE, this.page.note().trim(), docText(got.doc), threadsText(got.threads, this.work.session().id));
  }

  private async ask(): Promise<void> {
    this.got = undefined;
    const from = Date.now();
    const left = () => (this.bot === false ? this.ms.thread : this.ms.bot) - (Date.now() - from);
    let why: unknown;
    do {
      try {
        const start = await within(Math.min(this.ms.try, left()), this.work.api.call('GET', `/work/threads/${this.work.session().id}/start`));
        if (typeof start?.start?.bot !== 'boolean') throw new Error('no start in the answer');
        this.got = start.start as Start;
        this.bot = this.got.bot;
        this.page.stands(this.got.summary);
        this.missed = false;
        return;
      } catch (e) {
        why = e;
        // An answer that will not change: a server from before the route.
        if (e instanceof CloudError && e.status < 500 && e.status !== 429) break;
        await new Promise((r) => setTimeout(r, Math.max(0, Math.min(this.ms.again, left()))));
      }
    } while (this.bot !== false && left() > 0);
    const refused = why instanceof CloudError && why.status < 500 && why.status !== 429;
    this.missed = this.bot ?? !refused;
    log.warn(`start block not read in ${Date.now() - from} ms`, (why as Error)?.message ?? why);
  }
}

/** `p`, or a failure after `ms`; the key it asks for first has a limit of its own, longer than a message can wait. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function docText({ rev, text }: { rev: number; text: string }): string {
  if (!text.trim()) return 'Your Doc is empty.';
  const more = text.length > DOC_MAX ? `\n---\nThat is the first ${DOC_MAX} characters of ${text.length}: read the rest with doc_read, and make it shorter.` : '\n---';
  return `Your Doc, revision ${rev}:\n---\n${text.slice(0, DOC_MAX)}${more}`;
}

function threadsText(threads: Listed[], me: string): string {
  const at = `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const rank = (t: Listed) => (t.id === me ? -1 : (ORDER.indexOf(t.state ?? '') + ORDER.length + 1) % (ORDER.length + 1));
  const rows = [...threads].sort((a, b) => rank(a) - rank(b)).map((t) => listRow(t, me));
  let size = 0;
  const shown = rows.filter((r) => (size += r.length + 1) <= THREADS_MAX);
  const head = rows.length > 1 ? `You and the threads beneath you that are not Done, as they stood at ${at}:` : `No thread is open beneath you, as of ${at}. You:`;
  return [head, ...shown, ...(shown.length < rows.length ? [`and ${rows.length - shown.length} more: list_work`] : [])].join('\n');
}
