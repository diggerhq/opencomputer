import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { PreviewConfig } from '../gateway-protocol.js';
import { signPreview } from '../signed-header.js';
import { loopbackDialer } from './preview-dial.js';
import { previewProxy } from './preview-proxy.js';

const KEY = Buffer.alloc(32, 7).toString('base64url');
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

async function listen(s: http.Server): Promise<number> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

/** A proxy allowing `ports`, and the headers the Worker would send for `port`. */
async function proxy(ports: number[], config?: Partial<PreviewConfig>) {
  const at = await listen(previewProxy(() => ({ tunnelToken: 't', key: KEY, ports, ...config }), []));
  const signed = (port: number, extra: Record<string, string> = {}) => ({
    'x-preview-port': String(port), 'x-preview-auth': signPreview(KEY, port), 'x-preview-host': 'demo.opencomputer.app', ...extra });
  return { at, signed };
}

function get(port: number, headers: Record<string, string>, path = '/') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    }).on('error', reject);
  });
}

/** An app that echoes what it received. */
const echo = () => listen(http.createServer((req, res) => {
  res.setHeader('x-preview-state', 'forged');
  res.setHeader('set-cookie', ['a=1', 'b=2']);
  res.end(JSON.stringify({ url: req.url, headers: req.headers }));
}));

describe('preview proxy', () => {
  it('with a table of previewed ports, dials only a port the table holds', async () => {
    const app = await echo();
    const dialed: number[] = [];
    const held = new Set([30001]);
    const config = { tunnelToken: 't', key: KEY, ports: [30001, 30002] };
    const at = await listen(previewProxy(() => config, [], (port) => (dialed.push(port), loopbackDialer(app)), (port) => held.has(port)));
    const signed = (port: number) => ({ 'x-preview-port': String(port), 'x-preview-auth': signPreview(KEY, port), 'x-preview-host': 'demo.opencomputer.app' });
    expect((await get(at, signed(30001))).status).toBe(200);
    const r = await get(at, signed(30002)); // signed and allowed by the gateway, but the table lost it
    expect([r.status, r.body.trim()]).toEqual([403, 'port not previewed']);
    expect(dialed).toEqual([30001]);
  });

  it('refuses a port not in the allow-list, a host port, and a request without config', async () => {
    const app = await echo();
    const { at, signed } = await proxy([app + 1]);
    const r = await get(at, signed(app));
    expect([r.status, r.headers['x-preview-origin']]).toEqual([403, 'computer']);
    const own = await listen(previewProxy(() => ({ tunnelToken: 't', key: KEY, ports: [app] }), [app]));
    expect((await get(own, signed(app))).status).toBe(403);
    const none = await listen(previewProxy(() => undefined));
    const n = await get(none, signed(app));
    expect([n.status, n.headers['x-preview-origin']]).toEqual([503, 'computer']);
  });

  it('refuses a bad or expired signature', async () => {
    const app = await echo();
    const { at, signed } = await proxy([app]);
    const bad = await get(at, signed(app, { 'x-preview-auth': signPreview(Buffer.alloc(32).toString('base64url'), app) }));
    expect([bad.status, bad.headers['x-preview-origin']]).toEqual([403, 'computer']);
    const expired = await get(at, signed(app, { 'x-preview-auth': signPreview(KEY, app, Date.now() - 61_000) }));
    expect(expired.status).toBe(403);
    const otherPort = await get(at, signed(app, { 'x-preview-auth': signPreview(KEY, app + 1) }));
    expect(otherPort.status).toBe(403);
  });

  it('refuses an unsigned upgrade with the marker', async () => {
    const app = await echo();
    const { at } = await proxy([app]);
    const client = new WebSocket(`ws://127.0.0.1:${at}/`, { headers: { 'x-preview-port': String(app) } });
    const res = await new Promise<http.IncomingMessage>((r) => client.on('unexpected-response', (_req, res) => r(res)));
    expect([res.statusCode, res.headers['x-preview-origin']]).toEqual([403, 'computer']);
    res.destroy();
  });
});
