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
//   `doing`) pass the same filters at once. A call's input is the model's own,
//   passed as it is: who shows a string of it uses `whole` (api/preparing.ts).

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

export class Display {
  private open = new Map<string, Open>();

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
        return [{ ...e, delta: this.whole(e.delta) }];
      case 'task':
        return [e.doing ? { ...e, doing: this.whole(e.doing) } : e];
      default:
        return [e];
    }
  }

  /** What the blocks still open hold back, given up: the turn ended without their ends. */
  ended(): Live[] {
    return [...this.open.keys()].flatMap((k) => this.rest(k));
  }

  /** A whole string, filtered. */
  whole(s: string): string {
    const f = this.filter();
    return f.push(s) + f.flush();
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
    const delta = b?.filter.flush();
    return b && delta ? [{ t: 'live', kind: b.kind, id: b.id, delta, at: b.at, rest: true }] : [];
  }

  private filter(): ReminderFilter {
    const guard = this.hooks.guard?.stream() ?? ((s: string) => s);
    const secrets = this.hooks.secrets?.stream();
    return new ReminderFilter((t, end) => {
      const g = guard(t, end);
      return secrets ? secrets.push(g) + (end ? secrets.flush() : '') : g;
    });
  }
}
