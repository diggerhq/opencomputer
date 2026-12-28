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
// - a call's input and its output pass the guard and the secrets, every string
//   whole, before any reader shortens one (a title or an output cut through a
//   value would show part of it). Their reminder spans stay: they may be a
//   file's content. While an input is still being written, who shows a string
//   of it uses `whole` (api/preparing.ts);
// - a copy of the prompt is counted once: a block's whole record repeats what
//   its deltas were counted for.

import type { HarnessEvent, Live } from './harness/types.js';
import type { SessionHooks } from './session-types.js';
import { ReminderFilter } from './stream.js';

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
        return [{ ...e, input: strings(e.input, (s) => this.kept(s)) }];
      case 'tool_result':
        return [{ ...e, output: this.kept(e.output) }];
      case 'task':
        return [e.doing ? { ...e, doing: this.whole(e.doing) } : e];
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

  /** A string of a call's input, as the journal keeps it. */
  private kept(s: string): string {
    const r = this.hooks.secrets?.redact(s) ?? s;
    return this.hooks.guard?.redact(r) ?? r;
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
