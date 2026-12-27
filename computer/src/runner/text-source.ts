// Where the text of a Slack write came from (design 029, 0c): when the model's
// first and last deltas in it were heard, and which stretch of which block they
// are, so that a write joins the session log's blocks whichever process posts.
//
// It carries raw facts from the harness's delta to the write's telemetry and
// decides nothing: with it gone, Slack is sent the same calls at the same time.
//
// Invariants: positions and times only, never text. An offset is in UTF-16
// units of the block as the model wrote it. The filters upstream (stream.ts,
// silence.ts) may hold back or drop some of what was heard, so `last` is an
// upper bound of what the write shows, by what they held.

/** A place in the model's text: the block's id in the session's log (none before the log is attached), the offset in it, and when that delta was heard (epoch ms). */
export interface TextMark {
  at: number;
  item?: string;
  offset: number;
}

export interface TextSource {
  /** When the oldest of it was heard, on the clock of `queued_ms` (`performance.now()`). */
  made: number;
  /** Where it starts, and where it ends. */
  first: TextMark;
  last: TextMark;
  /** When the oldest of it left the filters for the live message (epoch ms). */
  releasedAt: number;
  /** It was withheld on purpose until then (silence.ts), epoch ms. */
  withheldUntil?: number;
}

/** Both, as one write carries them: the older's start, the newer's end. */
export const joined = (older: TextSource | undefined, newer: TextSource): TextSource => (older ? { ...older, last: newer.last } : newer);

/** The model's text as it is heard, until the live message takes it. */
export class TextTrail {
  private heardOf = new Map<string, number>();
  private made = 0;
  private first?: TextMark;
  private last?: TextMark;

  /** Text block `id` of the harness starts; it may reuse the id of one that ended. */
  began(id: string) {
    this.heardOf.delete(id);
  }

  heard(e: { id: string; delta: string; at?: number }, item?: string) {
    const at = e.at ?? Date.now();
    const from = this.heardOf.get(e.id) ?? 0;
    const to = from + e.delta.length;
    this.heardOf.set(e.id, to);
    if (!this.first) (this.first = { at, item, offset: from }), (this.made = performance.now());
    this.last = { at, item, offset: to };
  }

  /** The live message takes what was heard since the last time; nothing when that text never streamed. */
  release(): TextSource | undefined {
    const { made, first, last } = this;
    this.drop();
    return first && last && { made, first, last, releasedAt: Date.now() };
  }

  /** What was heard is not shown: it leaves no stamp for the next. */
  drop() {
    this.first = this.last = undefined;
  }

  ended() {
    this.drop();
    this.heardOf.clear();
  }
}
