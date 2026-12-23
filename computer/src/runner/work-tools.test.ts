import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { invoke, jsonSchema } from './tool.js';
import type { CloudCall } from './cloud.js';
import type { Work } from './work.js';
import { fileResult, workTools } from './work-tools.js';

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

describe('fileResult', () => {
  const rigFile = () => {
    const calls: Array<{ path: string; o: { body: Record<string, unknown>; key: string } }> = [];
    const w: Work = { api: { call: async (_m, p, o) => (calls.push({ path: p, o: o as never }), { protocol: 1 }) }, session: () => ({ id: 'cs_0000000000000001' }) as never };
    return { w, calls };
  };

  it('names a file in the workspace by its path there', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    const { w, calls } = rigFile();
    await fileResult(w, cwd, { path: path.join(cwd, 'repo', 'chart.png'), filename: 'chart.png' });
    expect(calls[0]!.o.body).toMatchObject({ kind: 'file', ref: 'repo/chart.png', title: 'chart.png' });
  });

  it('copies a file from outside the workspace into .sent/, by its content: the same bytes are the same result', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'ws-'));
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'render-'));
    writeFileSync(path.join(tmp, 'shot.png'), 'png bytes');
    const { w, calls } = rigFile();
    await fileResult(w, cwd, { path: path.join(tmp, 'shot.png'), filename: 'shot.png' });
    await fileResult(w, cwd, { path: path.join(tmp, 'shot.png'), filename: 'shot.png' });
    const ref = calls[0]!.o.body.ref as string;
    expect(ref).toMatch(/^\.sent\/[0-9a-f]{16}\/shot\.png$/);
    expect(readFileSync(path.join(cwd, '.sent', '.gitignore'), 'utf8')).toBe('*\n');
    expect(readFileSync(path.join(cwd, ref), 'utf8')).toBe('png bytes');
    expect(calls[1]!.o.key).toBe(calls[0]!.o.key);
  });
});

describe('the marks a thread makes on itself', () => {
  function marks(answer: (method: string, path: string) => unknown = () => ({ protocol: 1 })) {
    const calls: Array<{ method: string; path: string; o?: CloudCall }> = [];
    const w: Work = { api: { call: async (method, path, o) => (calls.push({ method, path, o }), answer(method, path)) }, session: () => ({ id: 'cs_0000000000000001' }) };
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
      { what: 'Which domain?', options: [{ label: 'example.com' }, { label: 'example.org', then: 'I move the cookie' }], recommend: 'example.org', holds: 'The deploy' },
      { id: 'toolu_1' },
    );
    expect(r.content[0].text).toMatch(/^Raised the need nd_0000000000000001/);
    expect(t.calls).toEqual([
      {
        method: 'PUT',
        path: '/work/threads/cs_0000000000000001/attention',
        // biome-ignore lint/suspicious/noThenProperty: a need option's `then` is the mutation table's field
        o: { body: { what: 'Which domain?', options: [{ label: 'example.com' }, { label: 'example.org', then: 'I move the cookie' }], recommend: 1, holds: 'The deploy' }, key: 'toolu_1' },
      },
    ]);
  });

  it('need_you refuses more than four options and a recommendation that is not one, before any call; a bare need is the shape before 026', async () => {
    const t = marks();
    const five = Array.from({ length: 5 }, (_, i) => ({ label: `o${i}` }));
    expect((await invoke(t.tools.need_you!, { what: 'Pick', options: five })).isError).toBe(true);
    expect((await invoke(t.tools.need_you!, { what: 'Pick', options: [{ label: 'a' }], recommend: 'b' })).isError).toBe(true);
    expect(t.calls).toEqual([]);
    expect((await invoke(t.tools.need_you!, { what: 'Approve the plan?' })).content[0].text).toBe('Marked as needing the person.');
    expect(t.calls[0]!.o?.body).toEqual({ what: 'Approve the plan?' });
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
