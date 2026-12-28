import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { Event } from './schema-events.js';

// The items of design 022 7.1: a file the agent sent, a card it posted, and
// where a person's message and its files came from.

const received = { input: 'hi', ifBusy: 'queue', delivery: 'started', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null };

describe('the events of surface-aware sessions (design 022 7.1)', () => {

  it('one recorded before surfaceId still decodes as an event, as an informational one', () => {
    const { surfaceId: _, ...before } = received;
    const envelope = { id: 'ev_0123456789abcdef', seq: 2, createdAt: '2026-11-30T12:00:00.000Z', sessionId: 'cs_0123456789abcdef', turnId: null, actor: null };
    expect(Schema.decodeUnknownSync(Event)({ ...envelope, type: 'message.received', data: before })).toMatchObject({ type: 'message.received', data: before });
  });
});
