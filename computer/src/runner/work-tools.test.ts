import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { invoke, jsonSchema } from './tool.js';
import type { CloudCall } from './cloud.js';
import type { Work } from './work.js';
import { workTools } from './work-tools.js';

const RES = 'res_0000000000000001';
const summary = {
  head: 'abc123',
  parts: [
    {
      title: 'Rows load in one query',
      claim: '`loadRows` asks once for every row of the organization.',
      points: ['The loop over ids is gone.'],
      files: [{ path: 'src/rows.ts', note: 'The query and the sort.' }, { path: 'src/rows.test.ts' }],
      excerpts: [{ path: 'src/rows.ts', side: 'new', start: 10, end: 14, why: 'The query.' }],
      eye: [{ text: 'The order now comes from the query.', path: 'src/rows.ts', line: 12 }],
    },
  ],
};

function rig() {
  const calls: Array<{ method: string; path: string; o: any }> = [];
  const w: Work = {
    api: { call: async (method, path, o) => (calls.push({ method, path, o }), { protocol: 1 }) },
    session: () => ({ id: 'cs_0000000000000001' }) as never,
    role: () => null,
  };
  const tool = workTools(w).find((t) => t.name === 'review_summary')!;
  return { tool, calls };
}

describe('review_summary', () => {
  it('sends the summary the model wrote to the review route, unchanged', async () => {
    const t = rig();
    const r = await invoke(t.tool, { result: RES, ...summary }, { id: 'toolu_1' });
    expect(r).toEqual({ content: [{ type: 'text', text: 'Saved the review summary.' }] });
    expect(t.calls).toEqual([{ method: 'PUT', path: `/work/results/${RES}/review`, o: { body: summary, key: expect.any(String) } }]);
  });

  it('refuses parts as an object, a part without a claim, and a field the summary does not have, before any call', async () => {
    const t = rig();
    for (const parts of [{ Rows: 'why' }, [{ title: 'Rows', files: [{ path: 'a' }] }], [{ ...summary.parts[0], weight: 'eye' }]]) {
      const r = await invoke(t.tool, { result: RES, head: 'abc123', parts });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/^Invalid arguments for tool review_summary: parts/);
    }
    expect(t.calls).toEqual([]);
  });

  it("shows the model the summary's fields, with what each is for", () => {
    const s = jsonSchema(rig().tool) as any;
    const part = s.properties.parts.items;
    expect(s.required).toEqual(expect.arrayContaining(['result', 'head', 'parts']));
    expect(Object.keys(part.properties)).toEqual(['title', 'claim', 'points', 'files', 'excerpts', 'eye']);
    expect(part.properties.excerpts.items.required).toEqual(['path', 'start', 'end']);
    for (const k of ['claim', 'points', 'excerpts', 'eye']) expect(part.properties[k].description).toBeTruthy();
  });

  it("reads the SDK's schema, copied unchanged (sdks/typescript: npm run schema)", () => {
    const sdk = path.resolve(import.meta.dirname, '../../../sdks/typescript/schema/review.v1.json');
    // The release holds computer/ only; in the repository the copy must match.
    if (!existsSync(sdk)) return;
    expect(readFileSync(path.resolve(import.meta.dirname, '../../schema/review.v1.json'), 'utf8')).toBe(readFileSync(sdk, 'utf8'));
  });
});

describe('the marks a thread makes on itself', () => {
  function marks(answer: (method: string, path: string) => unknown = () => ({ protocol: 1 })) {
    const calls: Array<{ method: string; path: string; o?: CloudCall }> = [];
    const w: Work = { api: { call: async (method, path, o) => (calls.push({ method, path, o }), answer(method, path)) }, session: () => ({ id: 'cs_0000000000000001' }), role: () => null };
    return { tools: Object.fromEntries(workTools(w).map((t) => [t.name, t])), calls };
  }

  it('need_you, mark_ready, propose_done and add_result are always loaded; withdraw_need is deferred', () => {
    const { tools } = marks();
    expect(['need_you', 'mark_ready', 'propose_done', 'add_result'].map((n) => tools[n]!.alwaysLoad)).toEqual([true, true, true, true]);
    expect(tools.withdraw_need!.alwaysLoad).toBeUndefined();
  });

  it('need_you sends its choices, the recommended one by index, and what it holds; it answers the need id', async () => {
    const t = marks(() => ({ value: { needId: 'nd_0000000000000001' } }));
    const r = await invoke(
      t.tools.need_you!,
      // biome-ignore lint/suspicious/noThenProperty: a need option's `then` is the mutation table's field
      { what: 'Which domain?', options: [{ label: 'example.com' }, { label: 'example.org', then: 'I move the cookie' }], recommend: 'example.org', holds: 'The deploy', detail: '  Run this:\n\n```sh\nlog show --last 1h\n```  ' },
      { id: 'toolu_1' },
    );
    expect(r.content[0].text).toMatch(/^Raised the need nd_0000000000000001/);
    expect(r.content[0].text).toContain('may not have reached them');
    expect(t.calls).toEqual([
      {
        method: 'PUT',
        path: '/work/threads/cs_0000000000000001/attention',
        // biome-ignore lint/suspicious/noThenProperty: a need option's `then` is the mutation table's field
        o: { body: { what: 'Which domain?', options: [{ label: 'example.com' }, { label: 'example.org', then: 'I move the cookie' }], recommend: 1, holds: 'The deploy', detail: 'Run this:\n\n```sh\nlog show --last 1h\n```' }, key: 'toolu_1' },
      },
    ]);
  });

  it('need_you refuses more than four options and a recommendation that is not one, before any call; a bare need is the shape before 026', async () => {
    const t = marks();
    const five = Array.from({ length: 5 }, (_, i) => ({ label: `o${i}` }));
    expect((await invoke(t.tools.need_you!, { what: 'Pick', options: five })).isError).toBe(true);
    expect((await invoke(t.tools.need_you!, { what: 'Pick', options: [{ label: 'a' }], recommend: 'b' })).isError).toBe(true);
    expect((await invoke(t.tools.need_you!, { what: 'Pick', detail: 'x'.repeat(4001) })).isError).toBe(true);
    expect(t.calls).toEqual([]);
    // An empty detail is not sent.
    expect((await invoke(t.tools.need_you!, { what: 'Approve the plan?', detail: '  ' })).content[0].text).toMatch(/^Marked as needing the person\. Text you wrote before this call may not have reached them/);
    expect(t.calls[0]!.o?.body).toEqual({ what: 'Approve the plan?' });
    expect(t.tools.need_you!.description).toContain('`detail`');
    expect(t.tools.need_you!.description).not.toContain('goes in your reply');
  });

  it('withdraw_need and propose_done act on the caller', async () => {
    const t = marks();
    await invoke(t.tools.withdraw_need!, { need: 'nd_0000000000000001', why: 'Found it in the README' }, { id: 'toolu_2' });
    await invoke(t.tools.propose_done!, {}, { id: 'toolu_3' });
    expect(t.calls).toMatchObject([
      { method: 'POST', path: '/work/needs/nd_0000000000000001/withdraw', o: { body: { why: 'Found it in the README' }, key: 'toolu_2' } },
      { method: 'POST', path: '/work/proposals', o: { body: { kind: 'done', target: 'cs_0000000000000001', what: 'Finished' }, key: 'toolu_3' } },
    ]);
  });
});
