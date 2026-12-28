// What may be shown of a harness's records: the one filter between the model
// and whoever watches it. Session passes every record through here before its
// readers (Slack's live message and thinking cards, the API tap and so the
// journal and its deltas), so they all read one stream and none filters text
// of its own.
//
// Taken out, in this order: <system-reminder> spans (stream.ts), copies of
// Calvin's own prompt (prompt-guard.ts), the session's secrets
// (session-secrets.ts). SILENT is not this file's: silence.ts judges the turn
// by it.
//
// Invariants:
// - a block of text or thinking is filtered as one stream, whatever pieces it
//   comes in: what could still become something withheld waits for the next
//   delta, or for the block's end, where a `rest` delta gives up what is left;
// - blocks never share state, so one ending cuts nothing in another;
// - every delta heard passes, empty when all of it waits: that the model wrote
//   is news too (the turn began, the session is not idle);
// - records that carry a whole string (`text`, `thinking`, a subagent's
//   `doing`) pass the same filters at once;
// - what a call or a subagent carries passes whole, before any reader shortens
//   it: a title, an output or an answer cut through a value would show part of
//   it. A call's input and output pass the guard and the secrets and keep
//   their reminder spans (they may be a file's content); a subagent's title,
//   answer and error pass like text. While an input is still being written,
//   who shows a string of it uses `whole` (api/preparing.ts);
// - the one cut made here is made between the two filters: the secrets are
//   taken out of the whole string (a millisecond a megabyte), then a string
//   over KEPT_HEAD + KEPT_TAIL loses its middle, and the guard, which reads
//   7 to 20 MB a second on the runner's one thread, reads only what is left.
//   Nothing it would withhold shows at either edge: the beginning ends where
//   the guard still waits for the next word, and the end is read from RUN_IN
//   characters earlier, so a copy that runs into it is known for one;
// - a copy of the prompt is counted once: a block's whole record repeats what
//   its deltas were counted for.

import type { HarnessEvent, Live } from './harness/types.js';
import type { SessionHooks } from './session-types.js';
import { ReminderFilter } from './stream.js';

/** What a string of a call keeps of its beginning and of its end when it is longer than both: the journal's inline limit and more, and far more than Slack shows. */
export const KEPT_HEAD = 96 * 1024;
export const KEPT_TAIL = 16 * 1024;
/** How far before the kept end the guard starts reading: the words a copy of the prompt must have run for to be known (prompt-guard.ts), many times over. */
const RUN_IN = 2048;
/** What is kept of a harness's word for a failure: a line of Slack, not a stack trace. */
const REASON_MAX = 1000;

interface Open {
  kind: Live['kind'];
  id: string;
  filter: ReminderFilter;
  /** When the oldest delta heard since the last text given was heard. */
  at?: number;
}

/** Every string in `v`, through `f`. */
const strings = (v: unknown, f: (s: string) => string): unknown =>
  typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => strings(x, f)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strings(x, f)])) : v;

export class Display {
  private open = new Map<string, Open>();
  /** Kinds whose last block streamed: its whole record is next. */
  private streamed = new Set<Live['kind']>();

  constructor(private hooks: Pick<SessionHooks, 'guard' | 'secrets'>) {}

  /** What the session's readers get of `e`. */
  shown(e: HarnessEvent): HarnessEvent[] {
    switch (e.t) {
      case 'live':
        return [this.delta(e)];
      case 'block':
        // At a start too: a message the model began again leaves its block open, and the next reuses the id.
        return [...this.rest(`${e.kind}:${e.id}`), e];
      case 'text':
      case 'thinking':
        return [{ ...e, delta: this.whole(e.delta, !this.streamed.delete(e.t)) }];
      case 'tool':
        return [{ ...e, input: this.input(e.input) }];
      case 'tool_result':
        return [{ ...e, output: this.kept(e.output) }];
      case 'task': {
        const shown = { ...e };
        for (const k of ['title', 'doing', 'result', 'error'] as const) if (e[k]) shown[k] = this.whole(e[k]);
        return [shown];
      }
      case 'error':
        return [{ ...e, message: this.reason(e.message) }];
      case 'turn_ended':
        return [e.detail ? { ...e, detail: this.reason(e.detail) } : e];
      default:
        return [e];
    }
  }

  /** What the blocks still open hold back, given up: the turn ended without their ends. */
  ended(): Live[] {
    const rest = [...this.open.keys()].flatMap((k) => this.rest(k));
    this.streamed.clear(); // no whole record follows a block the turn ended in
    return rest;
  }

  /** A whole string, filtered. `counted`: a copy of the prompt found in it is news (prompt-guard.ts). */
  whole(s: string, counted = true): string {
    const f = this.filter(counted);
    return f.push(s) + f.flush();
  }

  /** A call's input, every string of it as `kept` gives it: what a prompt shows of a call the model has not made yet. */
  input<T>(v: T): T {
    return strings(v, (s) => this.kept(s)) as T;
  }

  /** A string that is not the model's own writing (a call's input or output, a diff, a person's words), as it may be shown and cut. */
  kept(s: string): string {
    const r = this.hooks.secrets?.redact(s) ?? s;
    if (r.length <= KEPT_HEAD + KEPT_TAIL) return this.hooks.guard?.redact(r) ?? r;
    const guard = () => this.hooks.guard?.stream() ?? ((t: string) => t);
    // Never between the halves of one character.
    const pair = (i: number) => (r.charCodeAt(i) & 0xfc00) === 0xdc00 && (r.charCodeAt(i - 1) & 0xfc00) === 0xd800;
    const head = KEPT_HEAD - (pair(KEPT_HEAD) ? 1 : 0);
    const from = r.length - KEPT_TAIL + (pair(r.length - KEPT_TAIL) ? 1 : 0);
    const end = guard();
    end(r.slice(from - RUN_IN, from), false);
    return `${guard()(r.slice(0, head), false)}\n[… ${from - head} characters left out …]\n${end(r.slice(from), true)}`;
  }

  /** Why something failed, in the harness's words: filtered, then cut. */
  reason(s: string): string {
    return this.kept(s).slice(0, REASON_MAX).replace(/[\ud800-\udbff]$/, ''); // never half a character
  }

  private delta(e: Live): Live {
    const k = `${e.kind}:${e.id}`;
    let b = this.open.get(k);
    if (!b) this.open.set(k, (b = { kind: e.kind, id: e.id, filter: this.filter() }));
    const at = (b.at ??= e.at);
    const delta = b.filter.push(e.delta);
    if (delta) b.at = undefined;
    return { ...e, delta, at };
  }

  private rest(k: string): Live[] {
    const b = this.open.get(k);
    this.open.delete(k);
    if (b) this.streamed.add(b.kind);
    const delta = b?.filter.flush();
    return b && delta ? [{ t: 'live', kind: b.kind, id: b.id, delta, at: b.at, rest: true }] : [];
  }

  private filter(counted = true): ReminderFilter {
    const guard = this.hooks.guard?.stream(counted) ?? ((s: string) => s);
    const secrets = this.hooks.secrets?.stream();
    return new ReminderFilter((t, end) => {
      const g = guard(t, end);
      return secrets ? secrets.push(g) + (end ? secrets.flush() : '') : g;
    });
  }
}
