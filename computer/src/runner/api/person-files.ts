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
 */
export class TakenFiles {
  private waiting: Waiting[] = [];

  constructor(private copy: (files: Waiting[]) => void) {}

  /** A `message.received` with these files, on `turnId`. */
  received(eventId: string, turnId: string, files: PersonFile[] | undefined): void {
    for (const file of files ?? []) if (file.copy) this.waiting.push({ file, eventId, turnId });
  }

  /** The agent replied or called a tool in `turnId`: its files are copied. */
  taken(turnId: string): void {
    if (!this.waiting.some((w) => w.turnId === turnId)) return;
    const now = this.waiting.filter((w) => w.turnId === turnId);
    this.waiting = this.waiting.filter((w) => w.turnId !== turnId);
    this.copy(now);
  }

  /** `turnId` ended: what it did not take stays a link. */
  ended(turnId: string): void {
    this.waiting = this.waiting.filter((w) => w.turnId !== turnId);
  }
}
