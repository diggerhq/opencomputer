import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { pageTools } from './page-tools.js';
import { invoke } from './tool.js';
import type { Work } from './work.js';

const ME = 'cs_0000000000000001';
const page = {
  id: ME,
  sections: [
    { name: 'needs', rows: [] },
    { name: 'made', rows: [{ id: 'res_1', kind: 'file', title: 'before.png', state: null, createdAt: '2026-12-23T10:00:00.000Z', thread: null, visible: false, setBy: `agent:${ME}` }] },
  ],
};
const edit = async (call: Work['api']['call']) => {
  const w: Work = { api: { call }, session: () => ({ id: ME }), role: () => null };
  return invoke(pageTools(w).find((t) => t.name === 'page_edit')!, { items: [{ id: 'res_1', visible: false }] }, { id: 'toolu_1' });
};

describe('page_edit', () => {
  it('sends the items once and answers with the page after', async () => {
    const calls: unknown[] = [];
    const r = await edit(async (method, path, o) => (calls.push([method, path, o?.body]), { page }));
    expect(calls).toEqual([
      ['PUT', `/work/threads/${ME}/page`, { items: [{ id: 'res_1', visible: false }] }],
      ['GET', `/work/threads/${ME}/page`, undefined],
    ]);
    expect(r.content[0].text).toBe('Beside the conversation:\n\nMade:\nres_1  file  "before.png"  2026-12-23 10:00  not visible');
  });

  it('names what a refusal is about', async () => {
    const r = await edit(async () => {
      throw new CloudError(409, 'refused', 'Refused.', 'user_set', { error: { code: 'refused', reason: 'user_set', items: ['res_1'] } });
    });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('ask the person: res_1. Nothing was changed.');
  });
});
