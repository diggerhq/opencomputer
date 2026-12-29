import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { cloudApi, keptFetch, V1_PREFIX } from './cloud.js';

function rig(replies: Array<{ status: number; body?: unknown }>, expiresIn = 3_600_000) {
  const asked: Array<{ url: string; init: any }> = [];
  let keys = 0;
  const api = cloudApi({
    now: () => 0,
    key: async () => ({ token: `k${++keys}`, expiresAt: new Date(expiresIn).toISOString(), apiUrl: 'https://api.test/' }),
    fetch: (async (url: URL, init: any) => {
      asked.push({ url: String(url), init });
      const r = replies.shift()!;
      return new Response(r.body === undefined ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
    }) as never,
  });
  return { api, asked, keys: () => keys };
}

describe('cloudApi', () => {
  it("calls the public API with the session's key, the query, the body and the Idempotency-Key", async () => {
    const t = rig([{ status: 200, body: { ok: 1 } }, { status: 200, body: {} }]);
    expect(await t.api.call('POST', '/sessions', { body: { input: 'x' }, query: { a: 1, b: undefined }, key: 'toolu_1' })).toEqual({ ok: 1 });
    expect(t.asked[0].url).toBe('https://api.test/api/managed-agents/computer/sessions?a=1');
    expect(t.asked[0].init).toMatchObject({ method: 'POST', body: '{"input":"x"}', headers: { authorization: 'Bearer k1', 'content-type': 'application/json', 'idempotency-key': 'toolu_1' } });
    await t.api.call('GET', '/work/overview');
    expect(t.keys()).toBe(1); // the key is held until it nears its end
  });

  it('asks for a new key when the held one nears its end, and once after a 401', async () => {
    const soon = rig([{ status: 200, body: {} }, { status: 200, body: {} }], 4 * 60_000);
    await soon.api.call('GET', '/a');
    await soon.api.call('GET', '/a');
    expect(soon.keys()).toBe(2);
    const t = rig([{ status: 401, body: { error: { code: 'unauthorized' } } }, { status: 200, body: { ok: true } }]);
    expect(await t.api.call('GET', '/a')).toEqual({ ok: true });
    expect(t.asked.map((a) => a.init.headers.authorization)).toEqual(['Bearer k1', 'Bearer k2']);
  });

  it("takes the connectors' key header to no other origin: a redirect is not followed", async () => {
    const seen: unknown[] = [];
    const serve = async (answer: http.RequestListener) => {
      const s = http.createServer(answer);
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
    };
    const other = await serve((req, res) => (seen.push(req.headers), res.end('{}')));
    const edge = await serve((_, res) => res.writeHead(302, { location: other.url }).end());
    try {
      const api = cloudApi({ key: async () => ({ token: 'k', expiresAt: '2999-01-01T00:00:00Z', apiUrl: edge.url }) });
      await expect(api.call('GET', '/connectors', { prefix: V1_PREFIX })).rejects.toMatchObject({ status: 302 });
      expect(seen).toEqual([]);
    } finally {
      for (const { s } of [other, edge]) s.close(), s.closeAllConnections();
    }
  });

  it('a reply that is not JSON is an error, never an empty answer', async () => {
    // An app origin's page fallback answers a GET with HTML and a PUT with a bare 405.
    const t = rig([{ status: 200, body: '<!doctype html><html></html>' }, { status: 405, body: 'Method Not Allowed' }]);
    await expect(t.api.call('GET', '/feed')).rejects.toMatchObject({ status: 200, code: 'http_200' });
    await expect(t.api.call('PUT', '/work/tracks/trk_1/stand', { body: { stand: 'x' } })).rejects.toMatchObject({ status: 405, code: 'http_405' });
  });

  it('asks for the key ahead of the first call when told the session is known, and a failed ask is asked again', async () => {
    let asks = 0;
    const api = cloudApi({
      now: () => 0,
      key: async () => {
        if (++asks === 1) throw new Error('the host gave no key');
        return { token: 'k', expiresAt: new Date(3_600_000).toISOString(), apiUrl: 'https://api.test/' };
      },
      fetch: (async () => new Response('{}', { status: 200 })) as never,
    });
    api.ready!(); // fails, and throws nowhere
    await new Promise((r) => setImmediate(r));
    api.ready!();
    await Promise.all([api.call('GET', '/a'), api.call('GET', '/a')]); // both wait for the one asking under way
    expect(asks).toBe(2);
  });
});

describe('a refused key', () => {
  it('is not taken again from an asking that began without the refusal', async () => {
    const asked: Array<string | undefined> = [];
    const answers: Array<(token: string) => void> = [];
    const api = cloudApi({
      now: () => 0,
      key: (refused) => (asked.push(refused), new Promise((r) => answers.push((token) => r({ token, expiresAt: new Date(3_600_000).toISOString(), apiUrl: 'https://api.test/' })))),
      fetch: (async (_u: URL, init: RequestInit) => new Response('{}', { status: (init.headers as Record<string, string>).authorization === 'Bearer old' ? 401 : 200 })) as never,
    });
    api.ready!(); // the asking begun at the bind, which the host answers with the key it holds
    const call = api.call('GET', '/a');
    answers[0]('old');
    await new Promise((r) => setImmediate(r));
    api.ready!(); // nothing: the refused call's asking is under way
    answers[1]('new');
    expect(await call).toEqual({});
    expect(asked).toEqual([undefined, 'old']);
  });
});

// A new connection cost each turn's Org read about 40 ms (work 211); a kept one that fails a call would cost a turn its start.
describe('keptFetch', () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.closeAllConnections(), s.close();
  });

  /** A server that counts connections and requests; `drop(n)`: the nth request's socket is destroyed with no answer. */
  async function serve(drop?: number) {
    const seen: Array<{ method: string; socket: Socket; key?: string; agent?: string }> = [];
    const sockets = new Set<Socket>();
    const server = http.createServer({ keepAliveTimeout: 60_000 }, (req, res) => {
      seen.push({ method: req.method!, socket: req.socket, key: req.headers['idempotency-key'] as string | undefined, agent: req.headers['user-agent'] });
      if (seen.length === drop) return void req.socket.destroy();
      req.resume().on('end', () => (req.url!.endsWith('/empty') ? res.writeHead(204).end() : res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ n: seen.length }))));
    });
    server.on('connection', (s) => sockets.add(s));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, sockets };
  }
  const api = (url: string, f = keptFetch()) => cloudApi({ fetch: f, key: async () => ({ token: 'k', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), apiUrl: url }) });

  it('sends a later read on the connection of the one before, kept between them, and reads a reply with no body', async () => {
    const t = await serve();
    const a = api(t.url);
    expect(await a.call('GET', '/work/threads/s/start')).toEqual({ n: 1 });
    await new Promise((r) => setTimeout(r, 30));
    expect(await a.call('GET', '/work/threads/s/start')).toEqual({ n: 2 });
    expect(t.sockets.size).toBe(1);
    expect(await a.call('POST', '/x', { body: { a: 1 }, key: 'toolu_1' })).toEqual({ n: 3 });
    expect(await a.call('DELETE', '/empty')).toBeNull();
    expect(t.seen[0].agent).toBe('node'); // it is Node's fetch: the edge has seen no other
    expect(t.seen.map((s) => [s.method, s.key])).toEqual([['GET', undefined], ['GET', undefined], ['POST', 'toolu_1'], ['DELETE', undefined]]);
  });

  it('closes a connection nothing used for the idle time, and the next call opens another', async () => {
    const t = await serve();
    const a = api(t.url, keptFetch(40));
    await a.call('GET', '/a');
    await new Promise((r) => setTimeout(r, 120));
    expect([...t.sockets].every((s) => s.destroyed)).toBe(true);
    expect(await a.call('GET', '/a')).toEqual({ n: 2 });
    expect(t.sockets.size).toBe(2);
  });

  it('sends a call once more when its kept connection was gone, if sending twice cannot land twice', async () => {
    for (const write of [false, true]) {
      const t = await serve(2);
      const a = api(t.url);
      await a.call('GET', '/a');
      expect(await (write ? a.call('POST', '/x', { body: {}, key: 'toolu_1' }) : a.call('GET', '/a'))).toEqual({ n: 3 });
      expect(t.sockets.size).toBe(2);
    }
  });

  it('does not repeat a write that names no Idempotency-Key, and repeats no call twice', async () => {
    const bare = await serve(2);
    const a = api(bare.url);
    await a.call('GET', '/a');
    await expect(a.call('POST', '/x', { body: {} })).rejects.toMatchObject({ cause: { code: expect.stringMatching(/ECONNRESET|UND_ERR_SOCKET/) } });
    expect(bare.seen).toHaveLength(2);
    const dead = await serve();
    servers.at(-1)!.removeAllListeners('request').on('request', (req) => (dead.seen.push({ method: req.method!, socket: req.socket }), req.socket.destroy()));
    await expect(api(dead.url).call('GET', '/a')).rejects.toMatchObject({ cause: { code: expect.stringMatching(/ECONNRESET|UND_ERR_SOCKET/) } });
    expect(dead.seen).toHaveLength(2);
  });

  // A server that names no idle time, as the edge: what decides is the pool's own, not Node's 4 s (an HTTP server of Node's names one).
  it('keeps a connection whose server names no idle time, past the idle time it was given by no one', async () => {
    let connections = 0;
    const server = net.createServer((c) => (connections++, c.on('error', () => {}).on('data', () => c.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}'))));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const [idle, expected] of [[5_000, 1], [40, 2]]) {
        connections = 0;
        const a = api(url, keptFetch(idle));
        await a.call('GET', '/a');
        await new Promise((r) => setTimeout(r, 200));
        await a.call('GET', '/a');
        expect(connections).toBe(expected);
      }
    } finally {
      server.close();
    }
  });

  it('gives up at the time limit, a resent call within the same one', async () => {
    const t = await serve();
    const server = servers[0];
    server.removeAllListeners('request');
    server.on('request', () => {}); // never answers
    const from = Date.now();
    await expect(api(t.url).call('GET', '/a', { timeout: 60 })).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(Date.now() - from).toBeLessThan(1_000);
  });
});
