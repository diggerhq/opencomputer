import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../log.js';
import type { CloudKey } from './cloud.js';
import { type Connectors, serveConnectors } from './connectors.js';

const tool = (name: string, inputSchema: object = { type: 'object' }) => ({ name, description: name, inputSchema });

/** A platform whose list and behaviour the test sets, and what it was sent. */
async function platform() {
  const p = { tools: [tool('a')], text: undefined as unknown, status: 200, redirect: '', error: '', slowMs: 0, sse: false, cut: false, hang: false, stall: false, valid: 'key-1', seen: [] as { method: string; headers: http.IncomingHttpHeaders }[], url: '', close: () => {} };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const m = JSON.parse(body);
    p.seen.push({ method: m.method, headers: req.headers });
    if (req.url !== '/api/managed-agents/v1/mcp') return void res.writeHead(404).end('{}');
    if (req.headers['x-api-key'] !== p.valid) return void res.writeHead(401).end();
    if (p.redirect) return void res.writeHead(307, { location: p.redirect }).end();
    if (p.hang) return;
    if (p.stall && m.method === 'tools/call') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': open\n\n');
    if (p.cut && m.method === 'tools/call') return void req.socket.destroy();
    if (p.slowMs) await new Promise((r) => setTimeout(r, p.slowMs));
    if (p.status !== 200) return void res.writeHead(p.status).end(p.error);
    const at = Number(m.params?.cursor ?? 0); // a page each, so paging is always on
    const page = { tools: p.tools.slice(at, at + 1), ...(at + 1 < p.tools.length && { nextCursor: String(at + 1) }), ...(p.text !== undefined && { _meta: { 'dev.opencomputer/instructions': p.text } }) };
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

  async function setup(over: { key?: (refused?: string) => Promise<CloudKey> | undefined; now?: () => number; silentMs?: number } = {}) {
    const p = await platform();
    const key = (token: string) => Promise.resolve({ token, expiresAt: '2999-01-01T00:00:00Z', apiUrl: p.url });
    const c: Connectors = await serveConnectors({ key: (refused) => key(refused ? 'key-2' : 'key-1'), peerCheck: false, ...over });
    open.push(p, c);
    const link = c.link();
    const post = (method: string, params: object = {}, headers: Record<string, string> = {}) =>
      fetch(link.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    /** Lists as a harness does: the names it is given. */
    const list = async () => (await (await post('tools/list')).json()).result.tools.map((t: { name: string }) => t.name);
    return { p, link, post, list };
  }

  it("adds the session's key, passes only the protocol's headers, and asks for another key once when refused", async () => {
    const { p, post, list } = await setup();
    await list();
    p.seen = [];
    p.valid = 'key-2';
    const res = await post('tools/call', { name: 'a' }, { authorization: 'Bearer mine', cookie: 'c=1', 'x-destination': 'elsewhere', 'mcp-name': 'a', accept: 'application/json, text/event-stream' });
    expect(await res.json()).toMatchObject({ result: { ran: 'tools/call' } });
    expect(p.seen.map((s) => s.headers['x-api-key'])).toEqual(['key-1', 'key-2']);
    // Without this `accept` the platform would not stream, and a long call would be given up as silent.
    expect(p.seen[1].headers).toMatchObject({ 'mcp-name': 'a', accept: 'application/json, text/event-stream' });
    expect(p.seen[1].headers).not.toHaveProperty('authorization');
    expect(p.seen[1].headers).not.toHaveProperty('cookie');
    expect(p.seen[1].headers).not.toHaveProperty('x-destination');
  });

  it("takes the session's key to no other origin: a redirect is not followed", async () => {
    const { p, post } = await setup();
    const other = await platform();
    open.push(other);
    p.redirect = `${other.url}/api/managed-agents/v1/mcp`;
    expect(JSON.stringify(await (await post('tools/call', { name: 'a' })).json())).toContain('refused the call (307)');
    expect(other.seen).toEqual([]);
  });

  it('answers nobody without an address of its own', async () => {
    const { link } = await setup();
    expect((await fetch(new URL('/', link.url), { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(link.url)).status).toBe(405);
  });

  it('sends a call that was cut off once, and says its outcome is unknown', async () => {
    const { p, post, list } = await setup();
    await list();
    p.cut = true;
    expect((await (await post('tools/call', { name: 'a' })).json()).error.message).toMatch(/not known/);
    expect(p.seen.filter((s) => s.method === 'tools/call')).toHaveLength(1);
  });

  it.each([['before', { hang: true }], ['within', { stall: true }]])('gives up a call the platform falls silent on, %s its answer, in words', async (_, bad) => {
    const { p, post, list } = await setup({ silentMs: 100 });
    await list();
    Object.assign(p, bad);
    expect(await (await post('tools/call', { name: 'a' })).text()).toMatch(/"id":1,"error":.*stopped answering.*not known/);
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

  it('a cold harness costs the platform one list, whichever protocol it starts with', async () => {
    const { p, post, list } = await setup();
    const modern = { 'mcp-protocol-version': '2026-07-28' };
    expect((await (await post('server/discover', {}, modern)).json()).result).toMatchObject({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
    expect((await (await post('initialize', { protocolVersion: '2025-06-18' })).json()).result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
    expect((await (await post('initialize', { protocolVersion: '1999-01-01' })).json()).result.protocolVersion).toBe('2025-11-25');
    expect((await post('resources/list', {}, modern)).status).toBe(404);
    expect(await list()).toEqual(['a']);
    expect(p.seen.map((s) => s.method)).toEqual(['tools/list']);
  });

  it("gives the platform's text for the model in either handshake, whole or not at all, and never as a change of tools", async () => {
    const said = async (text: unknown) => {
      const { p, post, link, list } = await setup();
      Object.assign(p, { text, tools: [tool('a'), tool('b')] });
      const [older, modern] = [await post('initialize', { protocolVersion: '2025-11-25' }), await post('server/discover', {}, { 'mcp-protocol-version': '2026-07-28' })];
      await list();
      p.text = 'other words';
      expect(await link.drift()).toBe('none');
      return [(await older.json()).result.instructions, (await modern.json()).result.instructions];
    };
    const longest = 'x'.repeat(2000);
    expect(await said(longest)).toEqual([longest, longest]);
    for (const bad of [undefined, `${longest}x`, '', 7, { a: 1 }]) expect(await said(bad)).toEqual([undefined, undefined]);
  });

  const trouble: [string, object][] = [401, 403, 404, 500, 503].map((status) => [String(status), { status }]);
  it.each([...trouble, ['a hang', { hang: true }]])("the platform's trouble (%s) is an empty server to a harness that starts, and takes nothing from one that has tools", async (_, bad) => {
    const cold = await setup();
    Object.assign(cold.p, bad);
    const t0 = Date.now();
    expect((await cold.post('initialize', { protocolVersion: '2025-11-25' })).status).toBe(200);
    expect(await cold.list()).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1500); // one wait for both, not one each
    expect(await cold.link.drift()).toBe('none');

    let now = Date.now();
    const warm = await setup({ now: () => now });
    expect(await warm.list()).toEqual(['a']);
    Object.assign(warm.p, bad);
    now += 5000;
    const t1 = Date.now();
    expect(await warm.link.drift()).toBe('none');
    expect(await warm.list()).toEqual(['a']);
    expect(Date.now() - t1).toBeLessThan(1500);
  });

  it('finds the tools a harness could not list, once the platform answers', async () => {
    const { p, link, list } = await setup();
    p.status = 503;
    expect(await list()).toEqual([]);
    p.status = 200;
    expect(await link.drift()).toBe('added');
  });

  it('a spare has the tools in its first turn also when the first list is slow to come', async () => {
    let claimed: Promise<CloudKey> | undefined;
    const { p, link, list } = await setup({ key: () => claimed });
    expect(await list()).toEqual([]);
    p.slowMs = 600;
    claimed = Promise.resolve({ token: 'key-1', expiresAt: '2999-01-01T00:00:00Z', apiUrl: p.url });
    expect(await link.drift()).toBe('added');
  });

  it("logs the platform's code for a refused list, and nothing else of its answer", async () => {
    const said = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const { p, list } = await setup();
    p.status = 403;
    p.error = JSON.stringify({ error: { code: 'session_key_required', message: 'secret words' } });
    await list();
    p.error = JSON.stringify({ error: { code: 'sk-ant-secret-words' } });
    await list();
    const lines = said.mock.calls.map((c) => c.join(' '));
    said.mockRestore();
    expect(lines).toContain('connectors: the tools were not listed: the platform answered 403 (session_key_required) without a list');
    expect(lines).toContain('connectors: the tools were not listed: the platform answered 403 without a list');
    expect(lines.join()).not.toMatch(/secret.words/);
  });

  it('a turn waits less for a list once there is one', async () => {
    let now = Date.now();
    const { p, link, list } = await setup({ now: () => now });
    await list();
    now += 60_000;
    p.slowMs = 700;
    const t0 = Date.now();
    expect(await link.drift()).toBe('none');
    expect(Date.now() - t0).toBeLessThan(650);
  });

  it('a harness that never lists holds up no turn', async () => {
    const { link } = await setup();
    const t0 = Date.now();
    expect([await link.drift(), await link.drift()]).toEqual(['none', 'none']);
    expect(Date.now() - t0).toBeLessThan(400);
  });

  it.each([[403, /refused .*not carried out/], [502, /not known/]])('a call the platform answers with %s fails in words, not as a status', async (status, words) => {
    const { p, post, list } = await setup();
    await list();
    p.status = status;
    const res = await post('tools/call', { name: 'a' });
    expect(res.status).toBe(200);
    expect((await res.json()).error.message).toMatch(words);
  });

  it('stops replacing a harness that never catches up', async () => {
    const { p, link, list } = await setup();
    await list();
    p.tools = [];
    expect([await link.drift(), await link.drift(), await link.drift(), await link.drift()]).toEqual(['changed', 'changed', 'changed', 'none']);
  });

  it('without the route is asked again only later, and a spare finds the tools once it has a session', async () => {
    let now = Date.now();
    const { p, link, list } = await setup({ now: () => now });
    p.status = 404;
    expect(await list()).toEqual([]);
    expect(await link.drift()).toBe('none');
    expect(p.seen).toHaveLength(1);
    now += 6000;
    expect(await link.drift()).toBe('none');
    expect(p.seen).toHaveLength(2);
    now += 6000; // the second wait is longer
    expect(await link.drift()).toBe('none');
    expect(p.seen).toHaveLength(2);
    now += 6000;
    p.status = 200;
    expect(await link.drift()).toBe('added');

    let claimed: Promise<CloudKey> | undefined;
    const spare = await setup({ key: () => claimed });
    expect(await spare.list()).toEqual([]);
    expect(await spare.link.drift()).toBe('none');
    expect(spare.p.seen).toHaveLength(0);
    claimed = Promise.resolve({ token: 'key-1', expiresAt: '2999-01-01T00:00:00Z', apiUrl: spare.p.url });
    expect(await spare.link.drift()).toBe('added');
  });
});
