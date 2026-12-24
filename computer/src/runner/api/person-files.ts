// People's Slack files waiting for their turn to be taken (design 022 5.3
// step 4): the tap's part of work 150 piece 8. The entries and the copy are
// slack-files.ts's; this is only the rule, kept free of their imports.

import type { EventDataOf } from '../../api/schema-events.js';
import type { SlackFile } from '../../protocol.js';

export type Ref = EventDataOf<'message.received'>['attachments'][number];

/** A person's Slack file as its message records it, and, when it may be copied, what the copy needs. */
export interface PersonFile {
  ref: Ref & { external: NonNullable<Ref['external']> };
  copy?: {
    file: SlackFile;
    /** Who posted it, as the store's `author` takes it; null when we cannot name them. */
    author: string | null;
    /** The `ts` of the message it came with: a deletion there names it (piece 9). */
    messageTs: string;
  };
}

/** A file waiting for its turn to be taken: its entry, and the `message.received` it is on. */
export interface Waiting {
  file: PersonFile;
  eventId: string;
  turnId: string;
}

/**
 * The rule of 022 5.3 step 4, over the tap's events: files wait with the turn their message belongs to, are handed to
 * `copy` at the agent's first reply text or tool call in that turn, and are dropped when the turn ends before either.
 * A steered message's files wait for the harness to take the message in (`steeredInto`: the running turn's next
 * request, or the next turn, which the harness starts with the steers the last one did not take), and only then for
 * that turn's output: a tool call already under way when the steer landed is not the agent taking it.
 */
export class TakenFiles {
  /** Each with the turn whose output takes it; `null`: a steer not taken in yet. */
  private waiting: { w: Waiting; in: string | null }[] = [];

  constructor(private copy: (files: Waiting[]) => void) {}

  /** A `message.received` with these files, on `turnId`; `steered`: delivered to a running turn, not taken in yet. */
  received(eventId: string, turnId: string, files: PersonFile[] | undefined, steered = false): void {
    for (const file of files ?? []) if (file.copy) this.waiting.push({ w: { file, eventId, turnId }, in: steered ? null : turnId });
  }

  /** The harness took the waiting steers into `turnId`: their files now wait for its output. */
  steeredInto(turnId: string): void {
    for (const x of this.waiting) if (x.in === null) x.in = turnId;
  }

  /** `from`, a turn not begun yet, was replaced by `to` (a second message before the harness's first output): its files wait for `to`. */
  moved(from: string, to: string): void {
    for (const x of this.waiting) if (x.in === from) x.in = to;
  }

  /** The agent replied or called a tool in `turnId`: its files are copied. */
  taken(turnId: string): void {
    if (!this.waiting.some((x) => x.in === turnId)) return;
    const now = this.waiting.filter((x) => x.in === turnId).map((x) => x.w);
    this.waiting = this.waiting.filter((x) => x.in !== turnId);
    this.copy(now);
  }

  /** `turnId` ended: what it took in and did not take stays a link; steers not taken in yet go to the next turn. */
  ended(turnId: string): void {
    this.waiting = this.waiting.filter((x) => x.in !== turnId);
  }
}
