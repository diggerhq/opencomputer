// What request_connection asks the person for: a slip asks for something the thread cannot be given, or for another
// connector than the one the agent meant.

import { describe, expect, it, vi } from 'vitest';
import { cloudApi } from './cloud.js';
import { requestConnectionTool } from './request-connection.js';
import type { Work } from './work.js';

const [A, B, C, D, E, F] = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => `cn_${x.repeat(32)}`) as [string, string, string, string, string, string];
const PAGES: Record<string, object> = {
  '': { connectors: [{ id: A, name: 'Tracker' }, { id: B, name: 'Wiki' }], nextCursor: 'next' },
  // One named as a built-in service is, and one named with another's id.
  next: { connectors: [{ id: C, name: 'wiki' }, { id: D, name: 'gmail' }, { id: E, name: A }, { id: F, name: 'GitHub' }], nextCursor: null },
};

/** The edge: its general mount reads a key from `x-api-key` alone, the public API's from the authorization. */
function setup(beneathBot = false) {
  const ask = vi.fn(async () => {});
  const owner = vi.fn();
  const edge = async (url: URL, init: { headers: Record<string, string>; body?: string }) => {
    if (url.pathname === '/api/managed-agents/v1/connectors') {
      if (init.headers['x-api-key'] !== 'k') return Response.json({ error: 'missing or invalid API key' }, { status: 401 });
      return Response.json(PAGES[url.searchParams.get('cursor') ?? '']);
    }
    if (init.headers.authorization !== 'Bearer k') return Response.json({ error: { code: 'unauthorized' } }, { status: 401 });
    if (!beneathBot) return Response.json({ error: { code: 'refused', message: 'not a bot', reason: 'not_published' } }, { status: 409 });
    const { kind, id } = JSON.parse(init.body!);
    owner(kind, id);
    return Response.json({ value: { label: 'Gmail', owner: 'Dana Okafor' } });
  };
  const api = cloudApi({ key: async () => ({ token: 'k', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), apiUrl: 'https://api.test' }), fetch: edge as never });
  const tool = requestConnectionTool(ask, { api, session: () => ({ id: 'cs_0000000000000001' }), role: () => null } as unknown as Work);
  const run = async (service: string, repository?: string) => {
    const r = await tool.handler({ service, repository, reason: 'to file the bug' }, { id: 'toolu_1' } as never);
    return { isError: !!r.isError, text: JSON.stringify(r.content) };
  };
  return { ask, owner, run };
}

describe('request_connection', () => {
  it.each([
    ['linear', 'linear'],
    ['Gmail', 'gmail'],
    [D, D],
    [A, A],
    ['tracker', A],
    [C, C],
    ['github', F],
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

  it("asks a published bot's owner for a service or a repository, however it is capitalized", async () => {
    const { ask, owner, run } = setup(true);
    expect((await run('Gmail')).isError).toBe(false);
    expect(owner).toHaveBeenLastCalledWith('connection', 'gmail');
    await run('GitHub', 'acme/api');
    expect(owner).toHaveBeenLastCalledWith('repository', 'acme/api');
    expect(ask).not.toHaveBeenCalled();
  });
});
