import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CardSpecError } from '@json-render/chat';
import type { Spec } from '@json-render/core';
import { describe, expect, it, vi } from 'vitest';
import type { Card } from '../api/schema-objects.js';
import { CARD_CATALOG, type CardDraft, LIMITS, type CardLog, cardCalls, cardSender, componentList, postCardTool, SPEC_MAX, toSlack } from './post-card.js';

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

describe('toSlack', () => {
  // Pins the Block Kit json-render and Chat SDK produce, so an upgrade that changes it fails here.
  it('renders a card as Block Kit', () => {
    const { blocks, text } = toSlack(spec);
    expect(blocks.map((b) => b.type)).toEqual(['header', 'section', 'data_table', 'actions']);
    expect(JSON.stringify(blocks)).toContain('https://example.com');
    expect(text).toContain('Deploys');
  });

  it('refuses Button: clicks are not routed back yet', () => {
    const bad = { root: 'c', elements: { ...spec.elements, l: { type: 'Button', props: { id: 'go', label: 'Go' }, children: [] } } };
    expect(() => toSlack(bad)).toThrow();
  });

  it('refuses a second table rather than degrading it', () => {
    const two = { ...spec, elements: { ...spec.elements, c: { ...spec.elements.c, children: ['t', 't2'] }, t2: spec.elements.t } };
    expect(() => toSlack(two)).toThrow();
  });

  const issues = (s: Spec) => {
    try {
      toSlack(s);
    } catch (e) {
      return (e as CardSpecError).issues;
    }
    return [];
  };

  it('refuses an element that contains itself', () => {
    const self = { root: 'c', elements: { c: { type: 'Card', props: { title: 'T' }, children: ['c'] } } };
    expect(issues(self)).toEqual(['element "c" contains itself; a card is a tree, so no element may be its own descendant']);
  });

  it('refuses a cycle through another element', () => {
    const cycle = {
      root: 'c',
      elements: {
        c: { type: 'Card', props: { title: 'T' }, children: ['s'] },
        s: { type: 'Section', props: {}, children: ['c'] },
      },
    };
    expect(issues(cycle)).toEqual(['element "c" contains itself; a card is a tree, so no element may be its own descendant']);
  });

  // Slack draws such a chain once; the app would draw 2^20 elements.
  it('refuses a child shared by two parents', () => {
    const elements: Spec['elements'] = { c: { type: 'Card', props: { title: 'T' }, children: ['s0'] } };
    for (let i = 0; i < 20; i++) elements[`s${i}`] = { type: 'Section', props: {}, children: [`s${i + 1}`, `s${i + 1}`] };
    elements.s20 = { type: 'Text', props: { content: 'x' }, children: [] };
    const found = issues({ root: 'c', elements });
    expect(found).toHaveLength(20);
    expect(found).toContain('element "s1" is a child of more than one element; give each place its own element');
  });
});

/** A log of cards in memory; `redact` stands for the journal's redaction. */
function memLog(redact = (spec: unknown) => spec) {
  const cards: Card[] = [];
  const log: CardLog = {
    record: vi.fn((d: CardDraft) => {
      const c = { ...d, spec: redact(d.spec), subagentId: null };
      cards.push(c);
      return c;
    }),
    find: (id) => cards.find((c) => c.callId === id),
  };
  return { log, cards };
}

describe('cardSender', () => {
  it('records the card, then posts what the log stored to Slack', async () => {
    const order: string[] = [];
    const { log, cards } = memLog((s) => JSON.parse(JSON.stringify(s).replace('prod', '[redacted]')));
    const record = log.record;
    log.record = (d) => (order.push('record'), record(d));
    const slack = vi.fn(async (_t: string, _b: unknown) => void order.push('slack'));
    const r = await cardSender({ slack, log: () => log })(spec, 'tu_1');
    expect(r).toEqual({ ok: true, text: 'Posted the card. Slack: shown. App: shown.' });
    expect(order).toEqual(['record', 'slack']);
    expect(cards[0]).toMatchObject({ id: expect.stringMatching(/^cd_[0-9a-hjkmnp-tv-z]{16}$/), catalog: CARD_CATALOG, callId: 'tu_1', fallback: expect.stringContaining('Deploys') });
    expect(JSON.stringify(slack.mock.calls[0][1])).toContain('[redacted]');
  });

  it('answers "App: shown" without Slack', async () => {
    const { log, cards } = memLog();
    expect(await cardSender({ log: () => log })(spec)).toEqual({ ok: true, text: 'Posted the card. App: shown.' });
    expect(cards).toHaveLength(1);
  });

  it('posts to Slack as before when the session has no log', async () => {
    const slack = vi.fn(async () => {});
    expect(await cardSender({ slack })(spec)).toEqual({ ok: true, text: 'Posted the card. Slack: shown.' });
    expect(slack).toHaveBeenCalledOnce();
  });

  it('fails when nothing can show the card', async () => {
    expect(await cardSender({})(spec)).toMatchObject({ ok: false });
    const { log } = memLog();
    vi.mocked(log.record).mockReturnValueOnce(undefined);
    expect(await cardSender({ log: () => log })(spec)).toMatchObject({ ok: false, text: expect.stringContaining('could not be recorded') });
  });

  it('posts nothing new for a retried call', async () => {
    const { log, cards } = memLog();
    const slack = vi.fn(async () => {});
    const send = cardSender({ slack, log: () => log });
    await send(spec, 'tu_1');
    const r = await send(spec, 'tu_1');
    expect(r).toEqual({ ok: true, text: `This call already posted the card (${cards[0].id}); nothing new was posted. Slack: shown. App: shown.` });
    expect(cards).toHaveLength(1);
    expect(slack).toHaveBeenCalledOnce();
    await send(spec, 'tu_2');
    expect(cards).toHaveLength(2);
  });

  it('after a restart, a retried call claims only the app: whether Slack got the card is not known', async () => {
    const { log, cards } = memLog();
    await cardSender({ log: () => log })(spec, 'tu_1');
    const slack = vi.fn(async () => {});
    const r = await cardSender({ slack, log: () => log })(spec, 'tu_1');
    expect(r).toEqual({ ok: true, text: `This call already posted the card (${cards[0].id}); nothing new was posted. App: shown.` });
    expect(slack).not.toHaveBeenCalled();
  });

  it('when the record fails and Slack shows the card, answers "App: not recorded"', async () => {
    const { log } = memLog();
    vi.mocked(log.record).mockReturnValueOnce(undefined);
    const slack = vi.fn(async () => {});
    expect(await cardSender({ slack, log: () => log })(spec)).toEqual({ ok: true, text: 'Posted the card. Slack: shown. App: not recorded.' });
    expect(slack).toHaveBeenCalledOnce();
  });

  it('when the record fails and Slack refuses the card, fails', async () => {
    const { log } = memLog();
    vi.mocked(log.record).mockReturnValueOnce(undefined);
    const refuse = async () => Promise.reject({ data: { error: 'invalid_blocks' } });
    expect(await cardSender({ slack: refuse, log: () => log })(spec)).toEqual({
      ok: false,
      text: 'the card could not be recorded; nothing was posted. Slack: refused (invalid_blocks).',
    });
  });

  it('a recorded card Slack cannot be built from is not called a Slack refusal', async () => {
    // The redaction leaves a Table cell that is not a string: the card is in the log, Slack is not called.
    const { log } = memLog((s) => JSON.parse(JSON.stringify(s).replace('"120ms"', '{"x":1}')));
    const slack = vi.fn(async () => {});
    const r = await cardSender({ slack, log: () => log })(spec);
    expect(r).toMatchObject({ ok: true, text: expect.stringMatching(/^Posted the card\. Slack: not posted \(the card as recorded could not be built: .+\)\. App: shown\.$/) });
    expect(slack).not.toHaveBeenCalled();
  });

  it('refuses a spec over 16 kB, recording nothing', async () => {
    const { log, cards } = memLog();
    const big = { root: 'c', elements: { c: { type: 'Card', props: { title: 'x' }, children: ['t'] }, t: { type: 'Text', props: { content: 'x'.repeat(SPEC_MAX) }, children: [] } } };
    const r = await cardSender({ log: () => log })(big);
    expect(r).toMatchObject({ ok: false, text: expect.stringMatching(/^invalid card spec:\n- the spec is 16\.\d kB; a card holds at most 16 kB$/) });
    expect(cards).toHaveLength(0);
  });

  it('returns the issues of an invalid spec, recording and posting nothing', async () => {
    const { log, cards } = memLog();
    const slack = vi.fn(async () => {});
    const r = await cardSender({ slack, log: () => log })({ root: 'c', elements: { c: { type: 'Card', props: { title: 1 }, children: ['x'] } } });
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/^invalid card spec:\n- /);
    expect(slack).not.toHaveBeenCalled();
    expect(cards).toHaveLength(0);
  });

  it('refuses a card holding a secret, recording nothing', async () => {
    const { log, cards } = memLog();
    const slack = vi.fn(async () => {});
    const r = await cardSender({ slack, log: () => log, leaks: (b) => (b.toString().includes('prod') ? 'DEPLOY_ENV' : undefined) })(spec);
    expect(r).toMatchObject({ ok: false, text: expect.stringContaining('$DEPLOY_ENV') });
    expect(slack).not.toHaveBeenCalled();
    expect(cards).toHaveLength(0);
  });

  it('reports why Slack refused, per surface', async () => {
    const refuse = async () => Promise.reject({ data: { error: 'invalid_blocks' } });
    expect(await cardSender({ slack: refuse })(spec)).toEqual({ ok: false, text: 'nothing was posted. Slack: refused (invalid_blocks).' });
    const { log } = memLog();
    expect(await cardSender({ slack: refuse, log: () => log })(spec)).toEqual({ ok: true, text: 'Posted the card. Slack: refused (invalid_blocks). App: shown.' });
  });
});

describe('cardCalls', () => {
  it('is one message in the thread, as the live post sends it', () => {
    const [call, ...rest] = cardCalls({ spec }, { channel: 'C1', threadTs: '1.0' });
    expect(rest).toEqual([]);
    expect(call).toEqual({ method: 'chat.postMessage', args: { channel: 'C1', thread_ts: '1.0', ...toSlack(spec) } });
    expect(cardCalls({ spec }, { channel: 'C2' })[0].args).not.toHaveProperty('thread_ts');
  });
});

describe('postCardTool', () => {
  it('passes the call id, so a retry is found', async () => {
    const send = vi.fn(async () => ({ ok: true, text: 'Posted the card. App: shown.' }));
    const r = await postCardTool(send).handler({ spec }, { id: 'tu_9' });
    expect(send).toHaveBeenCalledWith(spec, 'tu_9');
    expect(r).toEqual({ content: [{ type: 'text', text: 'Posted the card. App: shown.' }] });
  });
});

describe('componentList', () => {
  it('lists the catalog without Button', () => {
    const list = componentList();
    expect(list).toContain('- Card:');
    expect(list).toContain('- LinkButton:');
    expect(list).not.toMatch(/^- Button:/m);
  });
});

describe('CARD_CATALOG', () => {
  // A change to the components or the limits fails here until the catalog is renamed, and the app given the new name.
  it('names this exact catalog', () => {
    const hash = createHash('sha256').update(componentList()).update(JSON.stringify(LIMITS)).digest('hex').slice(0, 16);
    expect({ [CARD_CATALOG]: hash }).toEqual({ '2026-11-30': '66ddacdb7f65bd5b' });
  });

  it("is the catalog the web app draws, with the same components", () => {
    const web = readFileSync(new URL('../../../web/src/surface/ui/card-spec.ts', import.meta.url), 'utf8');
    expect(web).toContain(`'${CARD_CATALOG}'`);
    const listed = [...componentList().matchAll(/^- (\w+):/gm)].map((m) => m[1]).sort();
    const drawn = [...web.match(/COMPONENTS = \[([^\]]*)\]/)![1].matchAll(/'(\w+)'/g)].map((m) => m[1]).sort();
    expect(drawn).toEqual(listed);
  });
});
