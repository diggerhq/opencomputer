import { describe, expect, it, vi } from 'vitest';
import { cardSender } from './post-card.js';

const spec = {
  root: 'c',
  elements: {
    c: { type: 'Card', props: { title: 'Deploys' }, children: ['f', 't', 'a'] },
    f: { type: 'Fields', props: {}, children: ['f1'] },
    f1: { type: 'Field', props: { label: 'Env', value: 'prod' }, children: [] },
    t: { type: 'Table', props: { headers: ['svc', 'p95'], rows: [['api', '120ms']] }, children: [] },
    a: { type: 'Actions', props: {}, children: ['l'] },
    l: { type: 'LinkButton', props: { label: 'Open', url: 'https://example.com' }, children: [] },
  },
};

describe('cardSender', () => {
  it('refuses a card holding a secret', async () => {
    const post = vi.fn(async () => {});
    const r = await cardSender({ slack: () => post, leaks: (b) => (b.toString().includes('prod') ? 'DEPLOY_ENV' : undefined) })(spec);
    expect(r).toMatchObject({ ok: false, text: expect.stringContaining('$DEPLOY_ENV') });
    expect(post).not.toHaveBeenCalled();
  });
});

it('reports the JSON byte limit to the model before recording or posting', async () => {
  const post = vi.fn(async () => {});
  const record = vi.fn();
  const send = cardSender({ slack: () => post, log: () => ({ find: vi.fn(), record }) });
  const card = { ...spec, state: { extra: 'é' } };
  card.state.extra += 'x'.repeat(16384 - Buffer.byteLength(JSON.stringify(card)));
  expect(await send(card)).toMatchObject({ ok: true });
  card.state.extra += 'x';
  expect(await send(card)).toEqual({ ok: false, text: 'invalid card spec:\n- the spec is 16385 bytes of JSON; a card holds at most 16384' });
  expect(post).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledTimes(1);
});

it('keeps a refused card as session output and never promises Slack delivery on retry', async () => {
  const records = new Set<string | null>();
  const record = vi.fn((card) => {
    records.add(card.callId);
    return { eventId: 'ev', turnId: null, data: { card } };
  });
  const post = vi.fn(async () => {
    expect(records.has('one')).toBe(true);
    throw new Error('invalid_blocks');
  });
  const send = cardSender({ slack: () => post, log: () => ({ record, find: (id) => records.has(id) ? record.mock.results[0].value : undefined }) });
  expect(await send(spec, 'one')).toEqual({ ok: false, text: 'The session recorded the card. Slack refused the card: invalid_blocks' });
  expect((await send(spec, 'one')).text).toContain('unconfirmed');
  await send(spec, 'two');
  expect([...records]).toEqual(['one', 'two']);
  expect(post).toHaveBeenCalledTimes(2);
  expect(record).toHaveBeenCalledTimes(2);
});
