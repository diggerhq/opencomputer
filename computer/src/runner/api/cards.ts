// Cards in the session's log (design 022 5.2): post_card's record, as the tap
// keeps it. A card is `card.posted { card }`, appended before Slack is posted
// to and before the `tool.completed` of its call (the append is synchronous,
// and the call completes only after the handler returns).
//
// Invariants:
// - a call posts at most one card: a retried call finds the card its `callId`
//   recorded, in memory or in the log's last turns (a runner restarted under
//   the same journal), and nothing new is recorded;
// - the card comes back as the journal stored it, after its redaction, so what
//   Slack is sent is what every reader of the log reads.

import type { JournalEvent } from '../../protocol.js';
import type { Card } from '../../api/schema-objects.js';
import type { CardDraft, CardLog } from '../post-card.js';

/** Turns of the log searched for a retried call's card. */
const RETRY_TURNS = 2;

export interface CardsHost {
  /** Appends one event and returns it as stored; undefined when the log refused it. */
  append(type: string, data: unknown, turnId: string | null): JournalEvent | undefined;
  /** The turn and subagent of a call the tap has seen start. */
  callOf(callId: string): { turnId: string; subagentId: string | null } | undefined;
  /** The running turn, if any. */
  turnId(): string | null;
  /** The log's last turns, oldest first. */
  tail(turns: number): JournalEvent[];
}

export class Cards implements CardLog {
  private byCall = new Map<string, Card>();

  constructor(private h: CardsHost) {}

  record(draft: CardDraft): Card | undefined {
    const call = draft.callId ? this.h.callOf(draft.callId) : undefined;
    const e = this.h.append('card.posted', { card: { ...draft, subagentId: call?.subagentId ?? null } }, call?.turnId ?? this.h.turnId());
    const card = (e?.data as { card?: Card } | undefined)?.card;
    if (card?.callId) this.byCall.set(card.callId, card);
    return card;
  }

  find(callId: string): Card | undefined {
    const known = this.byCall.get(callId);
    if (known) return known;
    for (const e of this.h.tail(RETRY_TURNS).reverse()) {
      const card = e.type === 'card.posted' ? (e.data as { card?: Card }).card : undefined;
      if (card?.callId === callId) return this.byCall.set(callId, card), card;
    }
    return undefined;
  }
}
