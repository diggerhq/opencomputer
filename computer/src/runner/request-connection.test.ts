// What request_connection asks the person for: a slip asks for something the thread cannot be given, or for another
// connector than the one the agent meant.

import { describe, expect, it, vi } from 'vitest';
import { CloudError } from './cloud.js';
import { requestConnectionTool } from './request-connection.js';
import type { Work } from './work.js';

const [A, B, C] = ['a', 'b', 'c'].map((x) => `cn_${x.repeat(32)}`) as [string, string, string];
const PAGES: Record<string, object> = {
  '': { connectors: [{ id: A, name: 'Tracker' }, { id: B, name: 'Wiki' }], nextCursor: 'next' },
  next: { connectors: [{ id: C, name: 'wiki' }], nextCursor: null },
};

function setup() {
  const ask = vi.fn(async () => {});
  const call = async (method: string, _path: string, o: { query?: { cursor?: string } }) => {
    if (method !== 'GET') throw new CloudError(409, 'refused', 'not a bot', 'not_published');
    return PAGES[o.query?.cursor ?? ''];
  };
  const tool = requestConnectionTool(ask, { api: { call }, session: () => ({ id: 'cs_0000000000000001' }), role: () => null } as unknown as Work);
  const run = async (service: string) => {
    const r = await tool.handler({ service, reason: 'to file the bug' }, { id: 'toolu_1' } as never);
    return { isError: !!r.isError, text: JSON.stringify(r.content) };
  };
  return { ask, run };
}

describe('request_connection', () => {
  it.each([
    ['linear', 'linear'],
    ['tracker', A],
    [C, C],
  ])('asks for %s', async (wanted, service) => {
    const { ask, run } = setup();
    expect((await run(wanted)).isError).toBe(false);
    expect(ask).toHaveBeenCalledWith({ service, reason: 'to file the bug' });
    expect((await run(wanted)).text).toContain('already asked');
  });

  it('asks nobody for a name two connectors share or none has, and says what there is', async () => {
    const { ask, run } = setup();
    for (const wanted of ['Wiki', 'jira']) {
      const r = await run(wanted);
      expect(r.isError).toBe(true);
      expect(r.text).toContain(B);
      expect(r.text).toContain(C);
    }
    expect(ask).not.toHaveBeenCalled();
  });
});
