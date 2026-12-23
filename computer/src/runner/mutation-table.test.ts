import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mutationRequest } from './mutation-table.js';
import { mutate, type Work } from './work.js';

describe('the mutation table', () => {
  it("is the server's, copied (npm run mutations)", () => {
    const server = path.resolve(import.meta.dirname, '../../../services/managed-agents/src/actors/org/mutations/table.ts');
    expect(readFileSync(path.resolve(import.meta.dirname, 'mutation-table.ts'), 'utf8')).toBe(readFileSync(server, 'utf8'));
  });

  it('sends a mutation by its route: path arguments in the path, the rest as the body, the key beside it', async () => {
    const calls: unknown[] = [];
    const w = { api: { call: async (...a: unknown[]) => void calls.push(a) }, session: () => ({ id: 'cs_0123456789abcdef' }) } as unknown as Work;
    await mutate(w, 'thread.attention', { sid: 'cs_0123456789abcdef', what: 'Pick one', options: [{ label: 'A' }, { label: 'B' }], recommend: 0 }, { key: 'k' });
    await mutate(w, 'need.withdraw', { needId: 'nd_0123456789abcdef' }, { key: 'k2' });
    expect(calls).toEqual([
      ['PUT', '/work/threads/cs_0123456789abcdef/attention', { key: 'k', body: { what: 'Pick one', options: [{ label: 'A' }, { label: 'B' }], recommend: 0 } }],
      ['POST', '/work/needs/nd_0123456789abcdef/withdraw', { key: 'k2', body: {} }],
    ]);
  });

  it('keeps the paths the tools wrote by hand before it', () => {
    const sid = 'cs_0123456789abcdef';
    const tid = 'trk_0123456789abcdef';
    const res = 'res_0123456789abcdef';
    const at = (name: Parameters<typeof mutationRequest>[0], args: Record<string, unknown>) => {
      const r = mutationRequest(name, args);
      return `${r.method} ${r.path}`;
    };
    expect(at('track.create', { tid })).toBe('POST /work/tracks');
    expect(at('thread.place', { sid, trackId: tid })).toBe(`PUT /work/threads/${sid}/track`);
    expect(at('thread.ready', { sid })).toBe(`PUT /work/threads/${sid}/ready`);
    expect(at('thread.attention', { sid })).toBe(`PUT /work/threads/${sid}/attention`);
    expect(at('thread.rename', { sid })).toBe(`PUT /work/threads/${sid}/title`);
    expect(at('proposal.create', {})).toBe('POST /work/proposals');
    expect(at('result.add', { resultId: res })).toBe(`PUT /work/results/${res}`);
    expect(at('review.save', { resultId: res })).toBe(`PUT /work/results/${res}/review`);
    expect(at('track.rename', { tid })).toBe(`PUT /work/tracks/${tid}/name`);
    expect(at('track.set_stand', { tid })).toBe(`PUT /work/tracks/${tid}/stand`);
    expect(at('doc.save', { tid })).toBe(`PUT /work/tracks/${tid}/doc`);
  });
});
