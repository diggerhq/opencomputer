// Whether a turn ended silent, and what Slack is shown before that is known
// (design 028 5.4): the one place that decides it. Session asks here, posts or
// withholds by the answer, and hands it to the log's `turn.completed`.
//
// The rule. A turn a person is in is silent when all it said was SILENT and it
// did nothing they were shown. A turn no person is in (a schedule's, a
// thread's below reporting) is silent when its last text is SILENT and nothing
// else, and it said nothing since its last step: what it said on the way was
// to itself. A turn that failed or was stopped is never silent.
//
// Invariants:
// - words with no step after them are the reply, whatever SILENT follows. A
//   hidden call is no step, nor one that tells of the work (NOT_WORK) or shows
//   something itself (a file, a card);
// - the answer to the summary's reminder (page.ts) is not the reply: it asks
//   for SILENT after the reply, so words it was asked after count;
// - a person among a turn's causes makes it theirs, and one who writes or
//   answers in it does so at once;
// - a turn the harness starts by itself takes after what it starts from: the
//   messages the last turn left unread, else the last turn;
// - `shown` always settles: by the turn's end, or `release` when the runner
//   goes before it.

import type { HarnessEvent } from './harness/types.js';
import { HIDDEN_TOOLS } from './format.js';
import { NOT_WORK } from './page.js';
import { POST_CARD_TOOL } from './post-card.js';
import { SEND_FILE_TOOL } from './send-file.js';
import { SILENT } from './system-prompt.js';

/** `text` without a SILENT that begins or ends it: SILENT is never shown. */
export function unmarked(text: string): string {
  const led = text.trimStart().startsWith(SILENT);
  const s = led ? text.trimStart().slice(SILENT.length).trimStart() : text;
  return s.trimEnd().endsWith(SILENT) ? s.trimEnd().slice(0, -SILENT.length).trimEnd() : s;
}

/** A block of text as it streams, without the SILENT `unmarked` would take off it: what could still be one is held back. */
export class Unmarking {
  private held = '';
  private led = true;
  /** Something of it was shown. */
  shown = false;

  push(t: string, end = false): string {
    let s = this.held + t;
    this.held = '';
    if (this.led) {
      s = s.trimStart();
      if (!end && SILENT.startsWith(s)) return (this.held = s), '';
      this.led = false;
      if (s.startsWith(SILENT)) s = s.slice(SILENT.length).trimStart();
    }
    const kept = end ? unmarked(s) : s.slice(0, mayEnd(s));
    if (!end) this.held = s.slice(kept.length);
    if (kept) this.shown = true;
    return kept;
  }
}

/** Where the SILENT that may yet end `s` begins, with the space before it: that space alone, when only it is there yet. */
function mayEnd(s: string): number {
  const at = s.lastIndexOf(SILENT[0]);
  const last = at < 0 ? '' : s.slice(at);
  return (last && (SILENT.startsWith(last) || last.trimEnd() === SILENT) ? s.slice(0, at) : s).trimEnd().length;
}

/** Calls the words before are still the reply after. */
const NO_STEP = new Set<string>([...NOT_WORK, SEND_FILE_TOOL, POST_CARD_TOOL]);

/** A turn so far. `passed`: it said SILENT, and `ended`: that is its last text; `refused`: for credits; `said` words, `since` its last step; `answered`: before the summary's reminder. */
const NEW = { passed: false, refused: false, said: false, since: false, worked: false, ended: false, answered: false };

export class Silence {
  private running = false;
  private attended = true;
  /** Who the next turn is from, when its message is on its way; and who sent the messages this turn has not read. */
  private next?: boolean;
  private unread?: boolean;
  private turn = { ...NEW };
  private settle?: (show: boolean) => void;
  /** While no person is in the running turn: true once it may be shown, false when it ended silent. Undefined: show it as it comes. */
  shown?: Promise<boolean>;
  /** The last message closed while nothing was shown: the next waits for it, as they all go out at once. */
  private behind?: Promise<unknown>;

  /** A message on its way to the model. `person`: it brings one into its turn (not-the-persons.ts); `steer`: into the running turn; `aside`: said to someone else there, so it joins only the turn that reads it first. */
  sent(person: boolean, steer: boolean, aside = false) {
    if (!steer) return void (this.next = person);
    this.unread = person || this.unread || false;
    if (person && !aside) this.joined();
  }

  /** Whether a person is in the running turn, or was in the last. */
  get person(): boolean {
    return this.attended;
  }

  /** A person is in the running turn from here. */
  joined() {
    if (!this.running) return;
    this.attended = true;
    this.show(true);
  }

  began() {
    this.running = true;
    this.attended = this.next || this.unread || (this.next ?? this.unread ?? this.attended);
    this.next = this.unread = this.behind = undefined;
    this.turn = { ...NEW };
    if (!this.attended) this.shown = new Promise((r) => (this.settle = r));
  }

  event(e: HarnessEvent) {
    const t = this.turn;
    if (e.t === 'request' && e.phase === 'start' && this.running) this.unread = undefined; // it carries them
    else if (e.t === 'tool' && !e.parent) {
      if (!HIDDEN_TOOLS.has(e.name)) t.worked = true;
      if (!NO_STEP.has(e.name)) t.since = false;
    } else if (e.t === 'limit' && e.kind === 'credits') t.refused = true;
    else if (e.t === 'text' && e.delta.trim()) {
      const words = unmarked(e.delta);
      if (words !== e.delta) t.passed = true;
      if (words) t.said = t.since = true;
      t.ended = e.delta.trim() === SILENT;
    }
  }

  /** The turn is about to end with `last`, and is asked what `reminder` comes to first (nothing, when undefined). It may have been stopped by then: only this turn is marked. */
  async asked(reminder: Promise<string | undefined> | undefined, last = '') {
    const t = this.turn;
    const ask = await reminder;
    if (ask && (t.since || last.trim())) t.answered = true;
    return ask;
  }

  /** The turn ended. `silent`: the agent chose not to reply; `hidden`: Slack shows nothing of it, being silent or refused for credits before it did anything (the gateway posts the paywall in its place). */
  ended(failed: boolean): { silent: boolean; hidden: boolean } {
    const t = this.turn;
    const nothing = !failed && !t.said && !t.worked;
    const silent = (nothing && t.passed) || (!failed && !this.attended && t.ended && !t.since && !t.answered);
    const hidden = silent || (nothing && t.refused);
    this.running = false;
    this.show(!hidden);
    return { silent, hidden };
  }

  /** The runner goes before the turn ended: what is withheld is shown. Settles once all but the open message is out. */
  release(): Promise<unknown> {
    this.show(true);
    return this.after();
  }

  /** What a new message of this turn waits for: `before`, and that it may be shown at all (false: never; 'withheld': only now, on purpose, so its age says nothing of Slack). */
  async after(...before: (Promise<unknown> | undefined)[]): Promise<boolean | 'withheld'> {
    const { shown } = this;
    await Promise.all([...before, this.behind]);
    return shown ? (await shown) && 'withheld' : true;
  }

  /** A message of this turn is closing, or its subagents' panel is posted, and output goes on in a new one. */
  closing(closed: Promise<unknown>) {
    if (this.shown) this.behind = closed;
  }

  private show(show: boolean) {
    this.settle?.(show);
    this.settle = this.shown = undefined;
  }
}
