// SILENT, the reply that posts nothing, and how text is shown without it
// (src/runner/silence.ts judges the turn by it). Pure; the runner and the
// platform's fold (thread-fold.ts) hold back the same characters.

export const SILENT = '<no-reply/>';

/** `text` without a SILENT that begins or ends it: SILENT is never shown. */
export function unmarked(text: string): string {
  const led = text.trimStart().startsWith(SILENT);
  const s = led ? text.trimStart().slice(SILENT.length).trimStart() : text;
  return s.trimEnd().endsWith(SILENT) ? s.trimEnd().slice(0, -SILENT.length).trimEnd() : s;
}

/** A block of text as it streams, as plain data: what could still be a SILENT is `held` back. `shown`: something of it was. */
export interface Held {
  held: string;
  led: boolean;
  shown: boolean;
}
export const held = (): Held => ({ held: '', led: true, shown: false });

/** The next piece of the block (`end`: its last), without the SILENT `unmarked` would take off it. */
export function show(b: Held, t: string, end = false): string {
  let s = b.held + t;
  b.held = '';
  if (b.led) {
    s = s.trimStart();
    if (!end && SILENT.startsWith(s)) return (b.held = s), '';
    b.led = false;
    if (s.startsWith(SILENT)) s = s.slice(SILENT.length).trimStart();
  }
  const kept = end ? unmarked(s) : s.slice(0, mayEnd(s));
  if (!end) b.held = s.slice(kept.length);
  if (kept) b.shown = true;
  return kept;
}

/** The same, as the runner holds it. */
export class Unmarking {
  private b = held();
  /** Something of it was shown. */
  get shown() {
    return this.b.shown;
  }
  push(t: string, end = false): string {
    return show(this.b, t, end);
  }
}

/** Where the SILENT that may yet end `s` begins, with the space before it: that space alone, when only it is there yet. */
function mayEnd(s: string): number {
  const at = s.lastIndexOf(SILENT.charAt(0));
  const last = at < 0 ? '' : s.slice(at);
  return (last && (SILENT.startsWith(last) || last.trimEnd() === SILENT) ? s.slice(0, at) : s).trimEnd().length;
}
