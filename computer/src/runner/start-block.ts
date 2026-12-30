// What a session starts from, and what it is shown of what moved since
// (design 028 5.3): the role note (role-notes.ts), and in a bot, whose sessions
// are renewed again and again, also what it goes on from: the summary, the Doc,
// and what is open. A bot is a thread of its own, the self, and the
// conversations beneath it; both are given the same, a conversation the self's.
// All of it comes from one read of Org, made before each message that starts a
// turn, which is also how the runner learns what its thread is.
//
// Invariants:
// - a harness session has the block before its first message, and again
//   with the first message after a compaction, which may have summarised it
//   away. It is given from the read made for that message, never an older one;
// - a message is never lost to the read, nor held long: a thread that is no
//   part of a bot waits THREAD_MS at most and is told nothing of a failure; one
//   that is waits BOT_MS and is told, has its note once, and the rest stays owed
//   to a message that starts a turn. A thread not known yet waits as a bot does
//   once, and after that as a thread, until Org answers, and is told each time:
//   a bot never answers as if it had no Doc;
// - an answer that cannot be read decides which note a session is given only
//   where it has none: one it has stands until an answer that can be read;
// - what is compared is what was shown, never what was read: a read whose
//   message was not sent loses no change. The agent's own writes count as shown;
// - a session that is new, though its thread is not, is given the last
//   messages of the one before it too (earlier.ts), also where the thread was
//   part of a bot when it was cleared and is not now; not after a compaction,
//   which summarised them. A conversation with none of its own is given those
//   Org has from before the bot had conversations;
// - how much of the Doc and of the threads is given is Org's to say;
// - what is written here is in what the model reads only, inside BLOCK, so it
//   is never taken for the person's words (harness/title.ts).

import { z } from 'zod';
import { log } from '../log.js';
import { CloudError } from './cloud.js';
import { DocTurn } from './doc-turn.js';
import { quoted } from './earlier.js';
import { Page } from './page.js';
import { listRow, type Listed } from './reach-tools.js';
import type { Actor } from '../api/schema-objects.js';
import { byPlatform, type Speaker } from './not-the-persons.js';
import { CONVERSATION_NOTE, inBlock, noteText, SELF_NOTE, TURNED } from './role-notes.js';
import type { Work } from './work.js';

/** What a thread is: a bot's own thread, a conversation of one, or neither. */
export type Role = 'thread' | 'self' | 'conversation';

const LISTED = z.object({
  id: z.string(),
  needs: z.array(z.object({})).nullish(),
  schedules: z.array(z.object({ when: z.object({ type: z.string() }) })).nullish(),
  conversation: z.object({ key: z.string(), spokeAt: z.string().nullish(), waits: z.boolean().nullish() }).nullish(),
});
/** A thread as Org lists it, checked for what `listRow` cannot do without. */
const row = z.custom<Listed>((t) => LISTED.safeParse(t).success);

/** What a bot goes on from: the self's, also where a conversation asks. */
const OF_BOT = {
  summary: z.string().nullable(),
  at: z.string(),
  /** `text`: its beginning, of `length` characters. `by`: who saved it last. */
  doc: z.object({ rev: z.number(), by: z.string().nullable(), text: z.string(), length: z.number() }),
  /** The self, then those beneath it, what it may have to act on first. */
  threads: z.array(row),
  /** How many are beneath it, listed or not. */
  open: z.number().optional(),
};

/** `GET /work/threads/{sid}/start`. An answer of another shape is no answer. */
const START = z.union([
  z.object({ bot: z.literal(true), ...OF_BOT }),
  z.object({
    bot: z.literal(false),
    /** `bot`: the self's id; `told`: everything said here has reached the self; `who`: the person's name, where the key is one person's. */
    conversation: z.object({ key: z.string(), bot: z.string(), told: z.boolean(), who: z.string().nullish() }),
    ...OF_BOT,
    /** The last messages from before the bot had conversations, where they are this one's to go on from. */
    earlier: z.array(z.object({ at: z.string(), who: z.string().nullable(), text: z.string() })).nullish(),
  }),
  z.object({ bot: z.literal(false), conversation: z.null().optional(), summary: z.string().nullable() }),
]);
type Start = z.infer<typeof START>;
type OfBot = Extract<Start, { at: string }>;

const roleOf = (s: Start): Role => (s.bot ? 'self' : s.conversation ? 'conversation' : 'thread');
const ofBot = (s: Start | undefined): OfBot | undefined => (s && 'at' in s ? s : undefined);

/** An answer this runner cannot read, but for what it says the thread is, where it says that much. */
class OtherShape extends Error {
  readonly role?: Role;
  constructor(answer: unknown) {
    super('an answer of another shape');
    const a = answer as { bot?: unknown; conversation?: unknown } | null | undefined;
    this.role = a?.bot === true ? 'self' : a?.conversation ? 'conversation' : undefined;
  }
}
/** A refusal: a server from before the route, or one that does not know the thread. */
const refused = (e: unknown): boolean => e instanceof CloudError && e.status < 500 && e.status !== 429;

/** Asked again, it would say the same. */
const lasting = (e: unknown): boolean => refused(e) || e instanceof OtherShape;

const THREAD_MS = 1000;
const BOT_MS = 10_000;
/** One try within them. */
const TRY_MS = 4000;
const AGAIN_MS = 300;
/** Answers in a row, a minute or a turn apart, that say nothing of whether a session may start anew and will not by themselves. */
const UNREAD_MAX = 3;

const BLIND = 'Where that fails too, say in your reply that you cannot read your Doc just now, and leave open what it may settle: never answer as if you had none.';
const UNLOADED = {
  self: `Your Doc and what is open beneath you could not be loaded for this message. Read the Doc with doc_read, and list_work, before you answer. ${BLIND}`,
  conversation: `Your Doc and what is open could not be loaded for this message. Read the Doc with doc_read, and list_work, before you answer. ${BLIND}`,
};
/** Org has never said what the thread is: its work goes on, but it may be a bot that has not been told so. */
const UNKNOWN = `This thread may be a bot's, which answers from its Doc: that could not be loaded for this message. If what you are asked supposes something you were not told (whom you work for, their rules, what was agreed), read the Doc with doc_read before you answer. ${BLIND}`;
const ANEW = 'You start this session anew: of what was said in it before, you have the messages below and nothing else. If this thread has a Doc, more may be in it (doc_read).';
const NOW = {
  thread: 'This thread is no longer part of a bot.',
  self: "This thread was made a bot, and is now the bot's own thread.",
  conversation: 'This thread is now a conversation of a bot.',
};
const REPLACES = 'What follows replaces what you were told about this session when it started.';
/** What Org calls a thread that nobody named, and that did not name itself. */
const UNNAMED = 'Untitled';
const NAME_IT = 'You have no name yet, and the person finds you by it. Give yourself one with rename in this turn, from what you are for: what reached you here, or your Doc.';
const MOVED = 'Changed since you were last shown it:';
const LOADED = 'What could not be loaded before:';

/** One asking of Org, as raw times (epoch ms): when it was asked and when that ended, read or given up (`missed`); `role`: what the thread is by that answer, or as last known when missed and known. Telemetry's `start.read`. */
export interface StartRead {
  asked_at: number;
  answered_at: number;
  result: 'read' | 'missed';
  role?: Role;
}

export class StartBlock {
  /** Org's answer for the message on its way in, used once; undefined when there is none. */
  private got?: Start;
  /** What the thread is, as last known. */
  private role?: Role;
  /** A read got no answer since the last that did. */
  private failing = false;
  /** Whose note is in the session. */
  private told?: Role;
  /** Only the note: the rest of a bot's block could not be loaded, and is owed still. */
  private bare = false;
  /** Answers in a row that were refused or could not be read, when asked whether it may start anew. */
  private unread = 0;
  /** What the session was last shown: the Doc's revision, and what is open. */
  private shown = { rev: 0, open: '' };
  /** That message's read got no answer, and it matters. */
  private missed = false;
  /** The harness session is a new one, and has not been told what came before it. */
  private anew = false;
  /** Nor is there anything of the thread's own to tell it: what Org keeps from before it is owed. */
  private first = false;
  private reading?: Promise<StartRead>;
  /** The bot's threads, as last read: the self, and each conversation's key by its id. */
  private self?: string;
  private conversations = new Map<string, string>();
  /** Whether a person is in the running turn (silence.ts). */
  private attended = () => true;
  /** The summary above its text box, which the same read says. */
  readonly page: Page;

  constructor(
    private readonly work: Work,
    private readonly ms = { thread: THREAD_MS, bot: BOT_MS, try: TRY_MS, again: AGAIN_MS },
  ) {
    this.page = new Page(work);
  }

  /** The harness session has nothing of the block: one started, or it was compacted. `anew`: nor of anything else said in it. `attended`: what tells whether a person is in its running turn. */
  lost(anew = false, attended = this.attended): void {
    this.attended = attended;
    (this.told = undefined), (this.bare = false);
    this.anew ||= anew;
  }

  /** What the thread is, as last known: by the note it has, which is what the agent goes by, else by Org's last answer. */
  get is(): Role {
    return this.told ?? this.role ?? 'thread';
  }

  /** Before the self's session is cleared: the turn that writes its Doc. None for any other thread. */
  docTurn(): DocTurn | undefined {
    return this.is === 'self' ? new DocTurn(this.work) : undefined;
  }

  /**
   * Whether the session may be cleared and go on from the block: a self's, and a conversation's once the self was told all
   * that was said in it. `later`: not yet, or Org does not say. After UNREAD_MAX answers that were refused or cannot be read
   * it is `no`: compacted as any thread, it loses nothing, and does not grow without end. A read of its own: a message on its
   * way in has another.
   */
  async mayStartAnew(): Promise<'yes' | 'no' | 'later'> {
    let s: Start;
    try {
      s = await this.fetch(this.ms.try);
    } catch (e) {
      return lasting(e) && ++this.unread >= UNREAD_MAX ? 'no' : 'later';
    }
    this.unread = 0;
    return s.bot || s.conversation?.told ? 'yes' : s.conversation ? 'later' : 'no';
  }

  /** Whose words a message is, where the thread knows more of its sender than its id. */
  speaker(actor: Actor | undefined): Speaker | undefined {
    if (!actor) return undefined;
    if (this.role === 'conversation' && actor.id === this.self) return { t: 'self' };
    if (this.role !== 'self') return undefined;
    if (byPlatform(actor)) return { t: 'platform' };
    const key = this.conversations.get(actor.id);
    return key === undefined ? undefined : { t: 'conversation', key };
  }

  /** What a thread started now is told of who started it; empty for an ordinary thread, whose task is as it wrote it. */
  startedBy(): string {
    if (this.is === 'thread') return '';
    const from = `${this.work.session().id}, ${this.is === 'self' ? "a bot's own thread" : "a bot's conversation with a person"}`;
    return `[Started by ${from}, ${this.attended() ? 'in a turn a person was in' : 'in a turn no person was in'}. What follows is the bot's account of the task.]`;
  }

  /** Asks Org, for a message on its way in. Never fails. One for a running turn (`steer`) asks only when the block is owed; nothing asked answers nothing. */
  read(steer: boolean): Promise<StartRead | undefined> {
    if (this.actor || (steer && this.told)) return Promise.resolve(undefined);
    return (this.reading ??= this.ask().finally(() => (this.reading = undefined)));
  }

  /** `text` as the model reads it, behind what it has yet to be told. `aside`: said to someone else, so nothing is asked of it. `earlier`: the messages before it. */
  before(text: string, aside: boolean, earlier: () => string = () => ''): string {
    // A person's actor is told its own (actor.ts); a harness's own command (`/compact`) stays as typed.
    if (this.actor) return text;
    const typed = text.startsWith('/');
    const owed = typed && this.told ? '' : this.owed(earlier);
    (this.got = undefined), (this.missed = false);
    return [owed, aside || typed || this.is !== 'thread' ? '' : TURNED, text].filter(Boolean).join('\n\n');
  }

  /** The agent read the Doc. */
  docRead(rev: number): void {
    this.shown.rev = rev;
  }

  /** The agent changed its Doc from `base` to `rev`. Whether it knew `base`: a bot edits from the block, and a person may have edited since. */
  docSaved(base: number, rev: number): boolean {
    const knew = this.told !== 'self' || this.bare || this.shown.rev === base;
    this.shown.rev = rev;
    return knew;
  }

  private get actor(): boolean {
    return this.work.role()?.name === 'actor';
  }

  /** What the session is yet to be told; empty when nothing. */
  private owed(earlier: () => string): string {
    const { got, told } = this;
    const role = got ? roleOf(got) : (told ?? this.role ?? 'thread');
    if (told !== role) return role === 'thread' ? this.asThread(earlier, told) : this.asBot(role, ofBot(got), earlier, told);
    if (role === 'thread') return this.missed ? inBlock(UNKNOWN) : ''; // missed: nobody knows yet that it is one
    if (this.missed) return inBlock(UNLOADED[role]);
    const now = ofBot(got);
    if (now && this.bare) return this.asBot(role, now, earlier, told);
    return now ? this.moved(role, now) : '';
  }

  /** What a bot's session was shown and is so no more, in full. */
  private moved(role: Exclude<Role, 'thread'>, got: OfBot): string {
    const open = openKey(got, this.self);
    const parts = [this.page.moved ? this.page.note(role) : '', got.doc.rev !== this.shown.rev ? docText(got.doc) : '', open !== this.shown.open ? this.open(role, got) : ''].filter(Boolean);
    this.page.shown();
    this.shown = { rev: got.doc.rev, open };
    return parts.length ? inBlock(MOVED, ...parts) : '';
  }

  private asThread(earlier: () => string, was?: Role): string {
    const before = this.anew ? earlier() : '';
    if (this.anew) (this.first = !before), (this.anew = false); // it may yet turn out a bot's
    (this.told = 'thread'), (this.bare = false);
    const note = `${noteText(!!this.work.session().slackThread)}${this.page.note('thread')}`;
    const more = [this.missed ? UNKNOWN : '', ...(before ? [ANEW, before] : [])].filter(Boolean);
    return [was ? inBlock(`${NOW.thread} ${REPLACES}`) : '', note, more.length ? inBlock(...more) : ''].filter(Boolean).join('\n\n');
  }

  private asBot(role: Exclude<Role, 'thread'>, got: OfBot | undefined, earlier: () => string, was?: Role): string {
    let before = this.anew ? earlier() : '';
    if (this.anew) (this.first = !before), (this.anew = false);
    const note = role === 'self' ? SELF_NOTE : CONVERSATION_NOTE;
    const head = was === role ? [LOADED] : [was ? `${NOW[role]} ${REPLACES}` : '', note];
    this.told = role;
    this.bare = !got;
    if (!got) return inBlock(...head, UNLOADED[role], before);
    if (this.first && 'earlier' in got) before = quoted(got.earlier ?? []);
    this.first = false;
    this.page.shown();
    this.shown = { rev: got.doc.rev, open: openKey(got, this.self) };
    const who = 'conversation' in got && got.conversation?.who;
    const unnamed = role === 'self' && got.threads.some((t) => t.id === this.self && t.title === UNNAMED);
    return inBlock(...head, unnamed ? NAME_IT : '', who ? `The person here is ${who}.` : '', this.page.note(role), docText(got.doc), this.open(role, got), before);
  }

  /** What is open, and in a self, which it wakes, what wakes it. */
  private open(role: Exclude<Role, 'thread'>, got: OfBot): string {
    const me = this.work.session().id;
    return role === 'self' ? `${clockText(got, me)}\n\n${threadsText(got, me)}` : threadsText(got, me, this.self);
  }

  private async fetch(ms: number): Promise<Start> {
    const answer = await within(ms, this.work.api.call('GET', `/work/threads/${this.work.session().id}/start`));
    const start = START.safeParse(answer?.start);
    if (!start.success) throw new OtherShape(answer?.start);
    return start.data;
  }

  private async ask(): Promise<StartRead> {
    this.got = undefined;
    const from = Date.now();
    const patient = this.role ? this.role !== 'thread' : !this.failing;
    const left = () => (patient ? this.ms.bot : this.ms.thread) - (Date.now() - from);
    let why: unknown;
    do {
      try {
        this.got = await this.fetch(Math.min(this.ms.try, left()));
        this.knows(this.got);
        this.missed = this.failing = false;
        return { asked_at: from, answered_at: Date.now(), result: 'read', role: this.role };
      } catch (e) {
        why = e;
        if (lasting(e)) break;
        await new Promise((r) => setTimeout(r, Math.max(0, Math.min(this.ms.again, left()))));
      }
    } while (patient && left() > 0);
    this.failing = true;
    // A part of a bot goes by its own note though the rest cannot be read: as an ordinary thread it would speak and act as one.
    if (why instanceof OtherShape && why.role && !this.told) (this.role = why.role), this.page.stands(undefined, why.role);
    this.missed = this.role ? this.role !== 'thread' : !refused(why);
    log.warn(`start block not read in ${Date.now() - from} ms`, (why as Error)?.message ?? why);
    return { asked_at: from, answered_at: Date.now(), result: 'missed', ...(this.role ? { role: this.role } : {}) };
  }

  private knows(s: Start): void {
    this.role = roleOf(s);
    this.page.stands(s.summary, this.role);
    this.self = s.bot ? this.work.session().id : s.conversation?.bot;
    this.conversations = new Map((ofBot(s)?.threads ?? []).flatMap((t) => (t.conversation ? [[t.id, t.conversation.key]] : [])));
  }
}

/** `p`, or a failure after `ms`; the key it asks for first has a limit of its own, longer than a message can wait. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function docText({ rev, text, length }: OfBot['doc']): string {
  if (!text.trim()) return 'Your Doc is empty.';
  const more = length > text.length ? `\n---\nThat is the first ${text.length} characters of ${length}: the rest is in doc_read. No session starts with more than this of it.` : '\n---';
  return `Your Doc, revision ${rev}:\n---\n${text}${more}`;
}

/** What wakes it. Its schedules themselves are on its line in the list of threads. */
function clockText({ threads }: OfBot, me: string): string {
  const set = threads.find((t) => t.id === me)?.schedules?.some((s) => s.status === 'active');
  return `${
    set ? 'What wakes you: a message, a thread directly beneath you that stops, and your schedules, listed with you below.' : 'You have no schedule that will run: only a message, or a thread directly beneath you that stops, wakes you.'
  } If nothing does for a day, OpenComputer does, and then after longer and longer, up to a week.`;
}

/** What is open, dated. `self`: the bot's own thread, where the reader is a conversation. */
function threadsText({ threads, open, at }: OfBot, me: string, self?: string): string {
  const when = `${at.slice(0, 16).replace('T', ' ')} UTC`;
  const beneath = open ?? threads.filter((t) => t.id !== (self ?? me)).length;
  const [who, under] = self ? [`Your own thread, ${self},`, 'it'] : ['You', 'you'];
  const head = beneath ? `${who} and the threads beneath ${under} that are not Done, ${beneath} in all, as they stood at ${when}:` : `No thread is open beneath ${self ? `your own thread, ${self}` : 'you'}, as of ${when}. ${self ? 'It' : 'You'}:`;
  const more = beneath + 1 - threads.length;
  return [head, ...threads.map((t) => listRow(t, me)), ...(more > 0 ? [`and ${more} more, not listed here`] : [])].join('\n');
}

/** What is open, to tell whether it moved: whether the self is at work is not news, to it or to its conversations. */
const openKey = ({ threads, open }: OfBot, self?: string): string => [open ?? '', ...threads.map((t) => listRow(t.id === self ? { ...t, state: undefined, mark: undefined } : t, ''))].join('\n');
