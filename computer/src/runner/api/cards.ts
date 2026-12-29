// Posted cards in the session's log (design 022 5.2): post_card's record, as
// the tap keeps it. A card is `card.posted`, appended once it is valid and
// holds no secret, before Slack is called, once per call (call-records.ts).
// Never revised: a surface that could not show it does not take it back.

import type { EventDataOf } from '../../api/schema-events.js';
import { mintId } from '../../session-ids.js';
import type { CallRecord, CallRecords } from './call-records.js';

export type CardData = EventDataOf<'card.posted'>['card'];

export interface CardLog {
  /** Appends `card.posted`; undefined when the log refused it. */
  record(card: Omit<CardData, 'id' | 'subagentId'>): CallRecord<'card.posted'> | undefined;
  find(callId: string): CallRecord<'card.posted'> | undefined;
}

export const cardLog = (records: CallRecords): CardLog => ({
  record: (card) => records.record('card.posted', card.callId, (subagentId) => ({ card: { id: mintId('cd'), ...card, subagentId } })),
  find: (callId) => records.find('card.posted', callId),
});
