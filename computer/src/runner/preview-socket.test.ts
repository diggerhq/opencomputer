import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { previewSocketFor } from '../ipc.js';
import { gatedPreviews, previewSocket, servedPreviews } from './preview-socket.js';

const closers: (() => void)[] = [];
afterEach(() => { for (const c of closers.splice(0)) c(); });

/** A run root with a preview socket for runner `r1`, as a container's runner and the host both see it. */
async function gate() {
  const run = mkdtempSync(path.join(os.tmpdir(), 'sp-prev-'));
  mkdirSync(path.join(run, 'runners'));
  const g = previewSocket(previewSocketFor(run, 'r1'));
  await once(g.server, 'listening');
  closers.push(() => (g.server.close(), rmSync(run, { recursive: true, force: true })));
  return { run, g, file: previewSocketFor(run, 'r1') };
}

async function app(body = 'hello from inside') {
  const s = http.createServer((req, res) => res.end(`${body} ${req.headers.host} ${req.url}`));
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  closers.push(() => (s.closeAllConnections(), s.close()));
  return (s.address() as net.AddressInfo).port;
}

/** Everything the socket answers to `line`, until it ends. */
function raw(file: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = net.connect(file, () => c.write(line));
    let got = '';
    c.on('data', (d) => (got += d)).on('end', () => resolve(got)).on('error', reject);
  });
}

/** One HTTP request through the socket, as the host's dialer makes it: the line, then the request. */
const get = async (file: string, port: number, urlPath = '/') => {
  const got = await raw(file, `${port}\nGET ${urlPath} HTTP/1.1\r\nHost: demo.example\r\nConnection: close\r\n\r\n`);
  return { ok: got.startsWith('ok\nHTTP/1.1 200 OK\r\n'), body: got.split('\r\n\r\n')[1] ?? '' };
};

describe('the preview socket', () => {
  it('ends without a reply for a port the runner did not preview, and for what is not a port line', async () => {
    const { g, file } = await gate();
    const port = await app();
    expect(await raw(file, `${port}\n`)).toBe('');
    for (const line of ['GET / HTTP/1.1\r\n', '1234567', '\n', '65536\n', '22 \n']) expect(await raw(file, line), line).toBe('');
    g.allow(port);
    expect((await get(file, port)).ok).toBe(true);
    g.revoke(port);
    expect(await raw(file, `${port}\n`)).toBe('');
  });
});

describe('gatedPreviews', () => {
  const fakeGate = () => {
    const ports = new Set<number>();
    return { ports, allow: (p: number) => void ports.add(p), revoke: (p: number) => void ports.delete(p), allowed: (p: number) => ports.has(p) };
  };

  it('restore: the ports and names the host gives back after a resume are as if `preview` had just succeeded', async () => {
    const g = fakeGate();
    const unpreviewed: string[] = [];
    const hooks = gatedPreviews({ preview: async (req) => ({ url: 'https://x', name: 'x', port: req.port, listening: true }), unpreview: async (name) => void unpreviewed.push(name) }, g);
    hooks.restore([{ port: 5173, name: 'demo' }, { port: 8080, name: 'api' }]);
    expect([...g.ports]).toEqual([5173, 8080]);
    await hooks.unpreview('demo');
    expect(unpreviewed).toEqual(['demo']);
    expect([...g.ports]).toEqual([8080]);
    // Without a socket (a runner outside a container) there is nothing to restore.
    expect(() => servedPreviews(undefined, { preview: async () => ({}) as never, unpreview: async () => {} }).restore([{ port: 1, name: 'n' }])).not.toThrow();
  });
});
