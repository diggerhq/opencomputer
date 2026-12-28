// What an agent reads when Org refuses a write of its: each reason in words that say what to do instead, and
// anything that is no refusal of Org's as it came, so a server that lacks a route is not told as a rule.

import { describe, expect, it } from 'vitest';
import { reachTools } from './reach-tools.js';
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
