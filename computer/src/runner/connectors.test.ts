import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { CloudKey } from './cloud.js';
import { type Connectors, resultOf, serveConnectors } from './connectors.js';

const tool = (name: string, inputSchema: object = { type: 'object' }) => ({ name, description: name, inputSchema });

/** A platform whose list and behaviour the test sets, and what it was sent. */
async function platform() {
  const p = { tools: [tool('a')], status: 200, sse: false, cut: false, valid: 'key-1', seen: [] as { method: string; headers: http.IncomingHttpHeaders }[], url: '', close: () => {} };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    p.seen.push({ method: m.method, headers: req.headers });
    if (req.url !== '/api/managed-agents/v1/mcp') return void res.writeHead(404).end('{}');
    if (req.headers['x-api-key'] !== p.valid) return void res.writeHead(401).end();
    if (p.cut && m.method === 'tools/call') return void req.socket.destroy();
    if (m.method === 'resources/list') return void res.writeHead(404).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } }));
    if (p.status !== 200) return void res.writeHead(p.status).end();
    const at = Number(m.params?.cursor ?? 0); // a page each, so paging is always on
    const page = { tools: p.tools.slice(at, at + 1), ...(at + 1 < p.tools.length && { nextCursor: String(at + 1) }) };
    const answer = JSON.stringify({ jsonrpc: '2.0', id: m.id, result: m.method === 'tools/list' ? page : { ran: m.method } });
    if (!p.sse) return void res.writeHead(200, { 'content-type': 'application/json' }).end(answer);
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\n\nevent: message\ndata: ${answer}\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  p.close = () => (server.close(), server.closeAllConnections());
  return p;
}

describe('the connectors endpoint', () => {
  const open: { close(): void }[] = [];
  afterEach(() => {
    for (const o of open.splice(0)) o.close();
  });

  async function setup(over: { key?: (refused?: string) => Promise<CloudKey> | undefined; now?: () => number } = {}) {
    const p = await platform();
    const key = (token: string) => Promise.resolve({ token, expiresAt: '2999-01-01T00:00:00Z', apiUrl: p.url });
    const c: Connectors = await serveConnectors({ key: (refused) => key(refused ? 'key-2' : 'key-1'), peerCheck: false, ...over });
    open.push(p, c);
    const link = c.link();
    const post = (method: string, params: object = {}, headers: Record<string, string> = {}) =>
      fetch(link.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    /** Lists as a harness does, following the pages. */
    const list = async () => {
      let cursor: string | undefined;
      do cursor = resultOf(await (await post('tools/list', cursor ? { cursor } : {})).text(), 1)?.nextCursor;
      while (cursor);
    };
    return { p, link, post, list };
  }

  it("adds the session's key, passes only the protocol's headers, and asks for another key once when refused", async () => {
    const { p, post } = await setup();
    p.valid = 'key-2';
    const res = await post('tools/call', { name: 'a' }, { authorization: 'Bearer mine', cookie: 'c=1', 'x-destination': 'elsewhere', 'mcp-session-id': 's1' });
    expect(await res.json()).toMatchObject({ result: { ran: 'tools/call' } });
    expect(p.seen.map((s) => s.headers['x-api-key'])).toEqual(['key-1', 'key-2']);
    expect(p.seen[1].headers).toMatchObject({ 'mcp-session-id': 's1' });
    expect(p.seen[1].headers).not.toHaveProperty('authorization');
    expect(p.seen[1].headers).not.toHaveProperty('cookie');
    expect(p.seen[1].headers).not.toHaveProperty('x-destination');
  });

  it('answers nobody without an address of its own', async () => {
    const { link } = await setup();
    expect((await fetch(new URL('/', link.url), { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(link.url)).status).toBe(405);
  });

  it('sends a call that was cut off once, and says its outcome is unknown', async () => {
    const { p, post } = await setup();
    await post('ping');
    p.cut = true;
    expect((await (await post('tools/call', { name: 'a' })).json()).error.message).toMatch(/not known/);
    expect(p.seen.filter((s) => s.method === 'tools/call')).toHaveLength(1);
  });

  it.each([false, true])('tells what changed since a harness listed (event stream: %s)', async (sse) => {
    const { p, link, list } = await setup();
    p.sse = sse;
    p.tools = [tool('a'), tool('b')];
    await list();
    expect(await link.drift()).toBe('none');
    p.tools = [tool('b'), tool('a'), tool('c')];
    expect(await link.drift()).toBe('added');
    await list(); // a list it did not ask to be held: a Codex subagent's
    expect(await link.drift()).toBe('added');
    link.relist();
    await list();
    expect(await link.drift()).toBe('none');
    p.tools = [tool('a'), tool('b', { type: 'object', required: ['x'] }), tool('c')];
    expect(await link.drift()).toBe('changed');
    p.tools = [tool('a')];
    expect(await link.drift()).toBe('changed');
  });

  it('goes on when the platform does not answer, and finds the tools a harness could not list', async () => {
    const { p, link, list } = await setup();
    p.status = 503;
    await list();
    expect(await link.drift()).toBe('none');
    p.status = 200;
    expect(await link.drift()).toBe('added');
  });

  it('stops replacing a harness that never catches up', async () => {
    const { p, link, list } = await setup();
    await list();
    p.tools = [];
    expect([await link.drift(), await link.drift(), await link.drift(), await link.drift()]).toEqual(['changed', 'changed', 'changed', 'none']);
  });

  it('takes a 404 that answers in the protocol for an unknown method, not for a missing route', async () => {
    const { link, post, list } = await setup();
    const res = await post('resources/list', {});
    expect([res.status, (await res.json()).error.code]).toEqual([404, -32601]);
    await list();
    expect(await link.drift()).toBe('none');
    expect(((await (await post('tools/list', {})).json()).result.tools)).toHaveLength(1);
  });

  it('is an empty server without the route, asked again later, and without a session', async () => {
    let now = Date.now();
    const { p, link, post, list } = await setup({ now: () => now });
    p.status = 404;
    expect((await (await post('initialize', { protocolVersion: '2025-11-25' })).json()).result).toMatchObject({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
    await list();
    expect(await link.drift()).toBe('none');
    expect(p.seen).toHaveLength(1);
    now += 11 * 60_000;
    p.status = 200;
    expect(await link.drift()).toBe('added');

    const spare = await setup({ key: () => undefined });
    expect((await (await spare.post('tools/list')).json()).result).toEqual({ tools: [] });
    expect(spare.p.seen).toHaveLength(0);
  });
});
