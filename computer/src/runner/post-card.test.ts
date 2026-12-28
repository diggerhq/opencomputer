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
