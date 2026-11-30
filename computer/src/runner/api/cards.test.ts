// The cards of the log (cards.ts): the log's tail is read once, when the tap
// starts, so posting a card costs one append; api-cards.test.ts holds the rest.

import { describe, expect, it, vi } from 'vitest';
import type { JournalEvent } from '../../protocol.js';
import { Cards, type CardsHost } from './cards.js';

const posted = (seq: number, callId: string): JournalEvent =>
  ({ seq, type: 'card.posted', turnId: 'tn_1', data: { card: { id: `cd_${seq}`, callId } } }) as unknown as JournalEvent;
const other = (seq: number): JournalEvent => ({ seq, type: 'text.delta', turnId: 'tn_1', data: {} }) as unknown as JournalEvent;

/** A host over `events`, read in pages as the journal reads. */
function host(events: JournalEvent[]): CardsHost & { read: ReturnType<typeof vi.fn> } {
  return {
    append: vi.fn((type: string, data: unknown) => ({ seq: events.length + 1, type, data }) as unknown as JournalEvent),
    callOf: () => undefined,
    turnId: () => 'tn_1',
    tailAfter: () => 0,
    read: vi.fn((after: number, limit: number) => events.filter((e) => e.seq > after).slice(0, limit)),
  };
}

describe('Cards', () => {
  it('reads the tail once, and finds a retried call from memory after', () => {
    const h = host([posted(1, 'tu_1')]);
    const cards = new Cards(h);
    const reads = h.read.mock.calls.length;
    expect(cards.find('tu_1')?.id).toBe('cd_1');
    expect(cards.find('tu_2')).toBeUndefined();
    cards.record({ id: 'cd_x', catalog: 'c', spec: {}, fallback: '', callId: 'tu_2' });
    expect(cards.find('tu_2')?.id).toBe('cd_x');
    expect(h.read.mock.calls.length).toBe(reads);
  });

  it('finds a card past the first 10,000 events of the tail', () => {
    const events = Array.from({ length: 10_050 }, (_, i) => other(i + 1));
    events.push(posted(10_051, 'tu_late'));
    expect(new Cards(host(events)).find('tu_late')?.id).toBe('cd_10051');
  });
});
