import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { apiJsonSchema } from './schema.js';
import { EVENT_DATA, EVENT_TYPES, Event } from './schema-events.js';

// The items of design 022 7.1: a file the agent sent, a card it posted, and
// where a person's message and its files came from.

const strict = <T extends keyof typeof EVENT_DATA>(type: T, data: unknown) =>
  Schema.decodeUnknownSync(EVENT_DATA[type] as unknown as Schema.Codec<unknown>)(data, { onExcessProperty: 'error' });
const SF = 'sf_0123456789abcdef';
const file = { id: 'at_0123456789abcdef', name: 'chart.png', mimetype: 'image/png', bytes: 2048, external: null };
const slackFile = { ...file, bytes: null, external: { surfaceId: SF, url: 'https://acme.slack.com/files/U1/F1/chart.png' } };
const received = { input: 'hi', ifBusy: 'queue', delivery: 'started', interruptedTurnIds: [], declinedAskIds: [], attachments: [], surfaceId: null };
const shared = { attachment: file, caption: 'Here it is', title: null, alt: 'A bar chart', callId: 'toolu_1', subagentId: null };
const card = { id: 'cd_0123456789abcdef', catalog: '1', spec: { root: 'r', elements: {} }, fallback: 'Revenue: 12', callId: null, subagentId: 'sa_0123456789ab' };

describe('the events of surface-aware sessions (design 022 7.1)', () => {
  it('message.received names its surface, or null when no surface sent it', () => {
    expect(strict('message.received', received)).toEqual(received);
    expect(strict('message.received', { ...received, surfaceId: SF })).toMatchObject({ surfaceId: SF });
    expect(() => strict('message.received', { ...received, surfaceId: 'slack' })).toThrow();
    const { surfaceId: _, ...before } = received;
    expect(() => strict('message.received', before)).toThrow(/surfaceId/);
  });

  it('one recorded before surfaceId still decodes as an event, as an informational one', () => {
    const { surfaceId: _, ...before } = received;
    const envelope = { id: 'ev_0123456789abcdef', seq: 2, createdAt: '2026-11-30T12:00:00.000Z', sessionId: 'cs_0123456789abcdef', turnId: null, actor: null };
    expect(Schema.decodeUnknownSync(Event)({ ...envelope, type: 'message.received', data: before })).toMatchObject({ type: 'message.received', data: before });
  });

  it("an attachment says where a person's file came from, and its size may be unknown", () => {
    expect(strict('message.received', { ...received, attachments: [file, slackFile] })).toMatchObject({ attachments: [file, slackFile] });
    expect(() => strict('message.received', { ...received, attachments: [{ ...file, external: undefined }] })).toThrow(/external/);
    expect(() => strict('message.received', { ...received, attachments: [{ ...slackFile, external: { surfaceId: 'x', url: 'u' } }] })).toThrow();
    expect(() => strict('message.received', { ...received, attachments: [{ ...file, bytes: -1 }] })).toThrow();
  });

  it('attachment.shared carries the file and what the tool was given, every field present', () => {
    expect(strict('attachment.shared', shared)).toEqual(shared);
    expect(strict('attachment.shared', { ...shared, caption: null, alt: null, callId: null, subagentId: 'sa_0123456789ab' })).toBeDefined();
    const { caption: _, ...short } = shared;
    expect(() => strict('attachment.shared', short)).toThrow(/caption/);
    expect(() => strict('attachment.shared', { ...shared, comment: 'x' })).toThrow();
  });

  it('card.posted carries the whole card, its id a cd_', () => {
    expect(strict('card.posted', { card })).toEqual({ card });
    expect(() => strict('card.posted', { card: { ...card, id: 'cd_1' } })).toThrow();
    const { fallback: _, ...noText } = card;
    expect(() => strict('card.posted', { card: noText })).toThrow(/fallback/);
  });

  it('both are known event types, in the envelope and the published schema', () => {
    const envelope = { id: 'ev_0123456789abcdef', seq: 3, createdAt: '2026-11-30T12:00:00.000Z', sessionId: 'cs_0123456789abcdef', turnId: null, actor: null };
    expect(EVENT_TYPES).toEqual(expect.arrayContaining(['attachment.shared', 'card.posted']));
    for (const [type, data] of [['attachment.shared', shared], ['card.posted', { card }]] as const)
      expect(Schema.decodeUnknownSync(Event)({ ...envelope, type, data })).toMatchObject({ type });
    const text = JSON.stringify(apiJsonSchema());
    for (const name of ['Event.attachment.shared', 'Event.card.posted', '"AttachmentRef"', '"Card"']) expect(text).toContain(name);
  });
});
