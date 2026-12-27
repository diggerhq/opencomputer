// Whether a turn ended silent, and what Slack is shown before that is known
// (design 028 5.4): the one place that decides it. Session asks here, posts or
// withholds by the answer, and hands it to the log's `turn.completed`.
//
// The rule. A turn a person is in is silent when all it said was SILENT and it
// did nothing they were shown. A turn no person is in (a schedule's, a
// thread's below reporting) is silent when its last text is SILENT and nothing
// else: what it said on the way was to itself. A turn that failed or was
// stopped is never silent.
//
// Invariants:
// - the answer to the summary's reminder (page.ts) is not the reply: the
//   reminder asks for SILENT after the reply, so words it was asked after
//   count, whatever the last text is;
// - a person's message into a turn no person was in makes it theirs, at once;
// - a turn the harness starts by itself takes after what it starts from: the
//   messages the last turn left unread, else the last turn;
// - `shown` always settles, by the turn's end at the latest.

import type { HarnessEvent } from './harness/types.js';
import { HIDDEN_TOOLS } from './format.js';
import { SILENT } from './system-prompt.js';

/** `text` without a SILENT that begins or ends it: SILENT is never shown. */
export function unmarked(text: string): string {
  const led = text.trimStart().startsWith(SILENT);
  const s = led ? text.trimStart().slice(SILENT.length).trimStart() : text;
  return s.trimEnd().endsWith(SILENT) ? s.trimEnd().slice(0, -SILENT.length).trimEnd() : s;
}

const NEW = { passed: false, said: false, worked: false, ended: false, answered: false };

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

  /** A message on its way to the model: `person` wrote it; `steer`: into the running turn. */
  sent(person: boolean, steer: boolean) {
    if (!steer) return void (this.next = person);
    this.unread = person || this.unread || false;
    if (person) this.joined();
  }

  /** A person is in the running turn from here. */
  joined() {
    if (!this.running) return;
    this.attended = true;
    this.show(true);
  }

  began() {
    this.running = true;
    this.attended = this.next ?? this.unread ?? this.attended;
    this.next = this.unread = this.behind = undefined;
    this.turn = { ...NEW };
    if (!this.attended) this.shown = new Promise((r) => (this.settle = r));
  }

  event(e: HarnessEvent) {
    const t = this.turn;
    if (e.t === 'request' && e.phase === 'start' && this.running) this.unread = undefined; // it carries them
    else if (e.t === 'tool' && !e.parent && !HIDDEN_TOOLS.has(e.name)) t.worked = true;
    else if (e.t === 'limit' && e.kind === 'credits') t.passed = true; // the gateway posts the paywall in its place
    else if (e.t === 'text' && e.delta.trim()) {
      const words = unmarked(e.delta);
      if (words !== e.delta) t.passed = true;
      if (words) t.said = true;
      t.ended = e.delta.trim() === SILENT;
    }
  }

  /** The turn was about to end with `last`, and is asked for its summary with `ask` first (nothing, when undefined). */
  asked(ask: string | undefined, last = '') {
    if (ask && last.trim()) this.turn.answered = true;
    return ask;
  }

  /** The turn ended: whether it was silent. */
  ended(failed: boolean): boolean {
    const t = this.turn;
    const nothing = t.passed && !t.said && !t.worked;
    const silent = !failed && (nothing || (!this.attended && t.ended && !t.answered));
    this.running = false;
    this.show(!silent);
    return silent;
  }

  /** What a new message of this turn waits for: `before`, and that it may be shown at all (false: never). */
  async after(...before: (Promise<unknown> | undefined)[]): Promise<boolean> {
    const { shown } = this;
    await Promise.all([...before, this.behind]);
    return (await shown) ?? true;
  }

  /** A message of this turn is closing, and output goes on in a new one. */
  closing(closed: Promise<unknown>) {
    if (this.shown) this.behind = closed;
  }

  private show(show: boolean) {
    this.settle?.(show);
    this.settle = this.shown = undefined;
  }
}
