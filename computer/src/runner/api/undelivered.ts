// What of the agent's could not be shown (design 029 S3): a surface refused a
// file, a card, a part of a reply or an ask for good, and the platform had the
// session's log say so (`delivery.failed`, through `host.record`). Here is what
// the agent hears of it, in its own terms: the thing it made, not the
// surface's call.
//
// Invariants:
// - none of it starts a turn (late-notes.ts);
// - a file or a card is told in the running turn, where the agent can send it
//   again another way. Part of a reply waits for the next message: in a thread
//   that takes nothing, told at once the agent would write again, fail again
//   and be told again;
// - only the platform knows whether another surface can show an ask. When
//   none can, it closes and the call that waits on it is answered; a
//   secret's or a connection's has none waiting, so it is told as a file is;
// - a notice is not the agent's, so it is recorded and not told;
// - what the log holds that no turn was told of is told by the next runner.

import type { EventDataOf } from '../../api/schema-events.js';
import type { Ask } from '../../api/schema-objects.js';
import type { SessionLog } from '../../api/session-log.js';
import { isEnding } from '../../api/fold.js';
import type { JournalEvent } from '../../protocol.js';

export type Failure = EventDataOf<'delivery.failed'>;

/** Turns of the log searched for the name of what was not shown. */
const NAMED_TURNS = 2;
const PAGE = 1000;
const NAME_MAX = 80;

const why = (code: string | null) => (code ? ` (${code})` : '');

/** The answer of a call whose ask nobody saw. */
export const unshown = (code: string | null) => `This could not be shown to the person${why(code)}, so nobody answered it.`;

/** A closed ask no call waits on (a secret's, a connection's: the agent went on after asking), as the agent is told of it. */
export function requestNote(ask: Ask, code: string | null): string | undefined {
  const wanted = ask.secret?.name ?? ask.connection?.service;
  return wanted && `Your request for ${wanted} could not be shown to the person${why(code)}.`;
}

function* eventsAfter(log: SessionLog, after: number): Generator<JournalEvent> {
  for (let from = after; ; ) {
    const page = log.hub.since(from, PAGE);
    yield* page;
    if (page.length < PAGE) return;
    from = page[page.length - 1].seq;
  }
}

/** The file's name, or the card's first line, as the log has it. */
function nameOf(log: SessionLog, { kind, id }: Failure['item']): string | undefined {
  if (!id) return undefined;
  for (const e of eventsAfter(log, log.journal.tailTurnsAfter(NAMED_TURNS))) {
    if (kind === 'file' && e.type === 'attachment.shared') {
      const { attachment } = e.data as EventDataOf<'attachment.shared'>;
      if (attachment.id === id) return attachment.name;
    }
    if (kind === 'card' && e.type === 'card.posted') {
      const { card } = e.data as EventDataOf<'card.posted'>;
      const line = card.fallback.split('\n').find((l) => l.trim())?.replace(/^[#*_\s]+|[*_\s]+$/g, '');
      if (card.id === id) return line && `"${line.length > NAME_MAX ? `${line.slice(0, NAME_MAX)}…` : line}"`;
    }
  }
  return undefined;
}

/** What the agent is told of `f`; undefined: nothing (a notice, a closed ask, a kind this build does not know). */
export function noteOf(log: SessionLog, f: Failure): string | undefined {
  const { kind } = f.item;
  if (kind === 'ask' && !f.noSurface && f.item.id && log.fold.ask(f.item.id)?.status === 'open') return `Your request did not reach the thread${why(f.code)}. It may still be answered elsewhere.`;
  if (kind === 'message') return `Part of your reply did not reach the thread${why(f.code)}; the person may not have seen it.`;
  if (kind !== 'file' && kind !== 'card') return undefined;
  const name = nameOf(log, f.item);
  return `${name ? `Your ${kind} ${name}` : `A ${kind} of yours`} did not reach the thread${why(f.code)}.`;
}

/** The notes no turn was given, for a runner that starts: what was held in the last one's memory, or recorded while none ran. */
export function untold(log: SessionLog): string[] {
  const last = log.journal.turns().findLast(({ turnId }) => {
    const t = log.fold.turn(turnId);
    return t && t.status !== 'queued' && t.trigger === 'message';
  });
  let running = false;
  let left: Failure[] = [];
  for (const e of eventsAfter(log, last ? last.seq - 1 : 0)) {
    if (e.type === 'turn.started') {
      running = true;
      // A person's message carried what waited; a turn a subagent's end started carried nothing.
      if ((e.data as EventDataOf<'turn.started'>).trigger === 'message') left = [];
    } else if (e.type === 'message.received') {
      // A mid-turn message also carries held notes, unless it answered or declined a prompt instead.
      const m = e.data as EventDataOf<'message.received'>;
      if (m.delivery === 'steered' && !m.answeredAskId && !m.declinedAskIds?.length) left = [];
    } else if (isEnding(e.type)) running = false;
    else if (e.type === 'delivery.failed') {
      const f = e.data as Failure;
      if (f.item.kind === 'message' || !running) left.push(f);
    }
  }
  return left.flatMap((f) => noteOf(log, f) ?? []);
}
