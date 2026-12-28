// Where the text of a Slack write came from (design 029, 0c): when the model's
// first and last deltas in it were heard, and which stretch of which block they
// are, so that a write joins the session log's blocks whichever process posts.
//
// It carries raw facts from the harness's delta to the write's telemetry and
// decides nothing: with it gone, Slack is sent the same calls at the same time.
//
// Invariants: positions and times only, never text. An offset is in UTF-16
// units released to the live message, after filtering. Times still name the
// original model deltas, including any time those filters held them.

/** A place in the model's text: the block's id in the session's log (none before the log is attached), the offset in it, and when that delta was heard (epoch ms). */
export interface TextMark {
  at: number;
  item?: string;
  offset: number;
}

export interface TextSource {
  /** When the oldest of it was heard, on the clock of `queued_ms` (`performance.now()`). */
  made?: number; // absent on a filtered tail without a new model delta
  /** Where it starts, and where it ends. */
  first: TextMark;
  last: TextMark;
  /** When the oldest of it left the filters for the live message (epoch ms). */
  releasedAt: number;
  /** It was withheld on purpose until then (silence.ts), epoch ms. */
  withheldUntil?: number;
}

/** Both, as one write carries them: the older's start, the newer's end. */
export function joined(older: TextSource | undefined, newer: TextSource): TextSource {
  if (!older) return newer;
  // A tail contributes positions only. Preserve the first actual delta's clock.
  if (older.made === undefined && newer.made !== undefined) return { ...newer, first: { ...older.first, at: newer.first.at } };
  return { ...older, last: newer.last };
}

/** The model's text as it is heard, until the live message takes it. */
export class TextTrail {
  private shown = new Map<string, number>();
  private id = '';
  private made = 0;
  private first?: TextMark;
  private last?: TextMark;

  /** Text block `id` of the harness starts; it may reuse the id of one that ended. */
  began(id: string) {
    this.drop();
    this.shown.delete(id);
  }

  heard(e: { id: string; delta: string; at?: number }, item?: string) {
    this.id = e.id;
    this.last = { at: e.at ?? Date.now(), item, offset: this.shown.get(e.id) ?? 0 };
    if (!this.first) {
      this.first = this.last;
      this.made = performance.now();
    }
  }

  /** Only text handed to Segment advances the cursor. A final filtered tail
   * can arrive without another raw delta: keep the last stamp for that tail. */
  release(length: number): TextSource | undefined {
    if (!this.last) return;
    const first = this.first ?? this.last;
    const made = this.first ? this.made : undefined;
    const offset = this.last.offset + length;
    this.shown.set(this.id, offset);
    this.last = { ...this.last, offset };
    this.first = undefined;
    return { made, first, last: this.last, releasedAt: Date.now() };
  }

  drop() {
    this.first = this.last = undefined;
  }

  ended() {
    this.drop();
    this.shown.clear();
  }
}
