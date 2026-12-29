// What an agent beneath a published bot reads when it asks for more (design 031 5), and when it is not beneath one and
// the person is asked instead: a slip here offers a speaker the owner's button, or takes everybody else's away.

import { describe, expect, it } from 'vitest';
import { askOwner } from './ask-owner.js';
import { CloudError } from './cloud.js';
import type { Work } from './work.js';

const work = (answer: () => unknown) => ({ api: { call: async () => answer() }, session: () => ({ id: 'cs_0000000000000001' }), role: () => null }) as unknown as Work;
const refuses = (reason?: string) =>
  work(() => {
    throw new CloudError(409, 'no', 'refused', reason);
  });
const ASK = { kind: 'connection', id: 'linear', reason: 'To read the issue' } as const;
const ask = (w: Work) => askOwner(w, ASK, { id: 'toolu_1' });
const text = (r: unknown) => JSON.stringify(r);

describe('askOwner', () => {
  it('says whom it asked for what, and to tell the person so', async () => {
    const r = await ask(work(() => ({ value: { label: 'Linear', owner: 'Dana Okafor' } })));
    expect(r?.isError).toBeFalsy();
    expect(text(r)).toContain('Asked Dana Okafor to let this bot use Linear');
  });

  it('of a secret, never sends the agent to the chat for it, asked or there already', async () => {
    const secret = (w: Work) => askOwner(w, { kind: 'secret', id: 'STRIPE_KEY', reason: 'To refund' }, { id: 'toolu_1' });
    const asked = text(await secret(work(() => ({ value: { label: 'the secret STRIPE_KEY', owner: 'Dana Okafor' } }))));
    expect(asked).toContain('Asked Dana Okafor to give this bot the secret STRIPE_KEY');
    const has = text(await secret(refuses('already_given')));
    expect(has).toContain('This bot has $STRIPE_KEY');
    for (const t of [asked, has]) expect(t).toContain('never ask for it in the chat');
  });

  it.each([
    ['declined', 'do not ask again'],
    ['not_a_service', 'call this again with service github and repository'],
    ['too_many_asks', 'never ask for a secret in the chat'],
  ])('refused with %s, says what to do instead', async (reason, words) => {
    const r = await ask(refuses(reason));
    expect(r?.isError).toBe(true);
    expect(text(r)).toContain(words);
  });

  it('leaves the person to be asked when it is no published bot, or the server has no such route', async () => {
    expect(await ask(refuses('not_published'))).toBeNull();
    expect(await ask(refuses())).toBeNull();
  });
});
