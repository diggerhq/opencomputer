// What an agent reads when Org refuses a write of its: each reason in words that say what to do instead, and
// anything that is no refusal of Org's as it came, so a server that lacks a route is not told as a rule.

import { describe, expect, it } from 'vitest';
import { CloudError } from './cloud.js';
import { listRow, reachTools } from './reach-tools.js';
import { invoke } from './tool.js';
import type { Work } from './work.js';

const ME = 'cs_0000000000000001';
const OTHER = 'cs_0000000000000002';

describe('tell_thread to the thread above', () => {
  it.each([
    ['conversation', 'steer'],
    ['thread', 'queue'],
    ['self', 'queue'],
  ] as const)('from a %s: %s', async (is, ifBusy) => {
    const sent: unknown[] = [];
    const call = async (method: string, _path: string, opts?: { body?: unknown }) => (method === 'POST' ? (sent.push(opts?.body), {}) : { threads: [{ id: ME, parent: OTHER }], hasMore: false });
    const w = { api: { call }, session: () => ({ id: ME }), role: () => null } as unknown as Work;
    const tool = reachTools(w, { is }).find((t) => t.name === 'tell_thread')!;
    expect((await invoke(tool, { thread: OTHER, message: 'May I?' }, { id: 'toolu_1' })).isError).toBeFalsy();
    expect(sent).toEqual([{ input: 'May I?', ifBusy }]);
  });
});

describe('mark_done', () => {
  const id = (n: number) => `cs_${String(n).padStart(16, '0')}`;
  /** Org answers each thread of the one write with its reason in `no`, or does it. */
  const rig = (no: Record<string, string> = {}) => {
    const sent: { path: string; body?: unknown; key?: string }[] = [];
    const call = async (_method: string, path: string, opts?: { body?: unknown; key?: string }) => {
      sent.push({ path, ...opts });
      if (path !== '/work/done') return {};
      const { items } = opts!.body as { items: { sid: string }[] };
      return { value: { op: 'op_1', items: items.map(({ sid }) => (no[sid] ? { sid, result: 'refused', reason: no[sid] } : { sid, result: 'done' })) } };
    };
    const w = { api: { call }, session: () => ({ id: ME }), role: () => null } as unknown as Work;
    const tool = reachTools(w).find((t) => t.name === 'mark_done')!;
    return { sent, end: (...ids: string[]) => invoke(tool, { threads: ids.map((thread) => ({ thread, outcome: 'Shipped' })) }, { id: 'toolu_1' }) };
  };
  const text = (r: Awaited<ReturnType<typeof invoke>>) => (r.content[0] as { text: string }).text.split('\n');

  it('ends several in one write, so one Undo, and says what came of each in the order asked', async () => {
    const { sent, end } = rig({ [id(4)]: 'working' });
    const r = await end(id(3), ME, id(4), id(5));
    expect(r.isError).toBeFalsy();
    expect(text(r)).toEqual([`${id(3)}: Done.`, expect.stringContaining('propose_done'), expect.stringContaining('still at work'), `${id(5)}: Done.`]);
    expect(sent).toEqual([{ path: '/work/done', key: 'toolu_1', body: { items: [id(3), id(4), id(5)].map((sid) => ({ sid, outcome: 'Shipped' })) } }]);
  });

  it.each(['user_set', 'waits_on_them'])('offers the person one that is theirs to end: %s', async (reason) => {
    const { sent, end } = rig({ [id(3)]: reason });
    const r = await end(id(3));
    expect(r.isError).toBeFalsy();
    expect(text(r)).toEqual([expect.stringContaining('offered to the person')]);
    expect(sent.at(-1)!.body).toMatchObject({ kind: 'done', what: 'Shipped', args: { outcome: 'Shipped' } });
  });

  it('fails when none was ended or offered', async () => {
    const { sent, end } = rig({ [id(3)]: 'scheduled' });
    expect((await end(id(3))).isError).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe('list_work', () => {
  it('names what a thread made, with its link and state, and counts where only a number is known', () => {
    const pr = { type: 'pr', ref: 'https://github.com/o/r/pull/1', title: 'Fix it', state: 'merged' };
    expect(listRow({ id: 'cs_1', results: [pr, { type: 'file', ref: 'notes.md', title: null, state: null }] }, ME)).toContain('results: pr https://github.com/o/r/pull/1 "Fix it" (merged); file notes.md');
    expect(listRow({ id: 'cs_1', results: Array(7).fill(pr) }, ME)).toContain('; and 2 earlier');
    expect(listRow({ id: 'cs_1', results: 2 }, ME)).toContain('2 results');
  });
});
