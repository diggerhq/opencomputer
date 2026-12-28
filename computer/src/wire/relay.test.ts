import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { signWire } from '../signed-header.js';
import { startRelay, type Relay } from './relay.js';
import { accessFor, connectClient, fakeDial, fakeHost, sid, until } from './test-fakes.js';

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c().catch(() => {});
  cleanup = [];
});

async function setup(o: { sessions?: string[]; key?: string | null; dial?: Parameters<typeof fakeDial>[0]; access?: ReturnType<typeof accessFor>[] } = {}) {
  const sessions = o.sessions ?? [sid()];
  const host = await fakeHost({ key: o.key, access: o.access ?? sessions.map((s) => accessFor(s)) });
  const writers = fakeDial(o.dial);
  const relay: Relay = await startRelay({ host: '127.0.0.1', port: 0, socket: host.socket, version: 'test', region: 'test-1', dial: writers.dial, telemetryMs: 3_600_000 });
  cleanup.push(() => host.close(), () => relay.close());
  if (o.key !== null) await until(() => relay.hostLink.key !== null);
  else await until(() => relay.hostLink.connected);
  return { host, relay, writers, sessions, port: relay.port };
}

/** The HTTP status an upgrade gets (101 when it is upgraded). */
const upgradeStatus = (port: number, headers: Record<string, string>) =>
  new Promise<number | undefined>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/connect', headers: { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': 'opc.v1', ...headers } });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on('error', () => resolve(undefined));
    req.end();
  });

const claims = { member: 'usr_x', keyId: 'ak_000000000000', client: '', scope: {} };

describe('the upgrade', () => {
  it('refuses a request without a valid signature before upgrading (403)', async () => {
    const { port } = await setup();
    expect(await upgradeStatus(port, signWire('wrong-key', claims))).toBe(403);
  });
});

describe('frames', () => {
  it('knows no session write: those go through the inbox over HTTP', async () => {
    const { port, sessions, writers } = await setup();
    const c = connectClient(port);
    await c.next((m) => m.method === 'ready');
    for (const method of ['turns.send', 'turns.cancel', 'asks.answer', 'asks.dismiss', 'sessions.interrupt', 'sessions.update', 'sessions.compact', 'sessions.suspend', 'sessions.resume', 'subagents.stop']) {
      expect((await c.call(method, { sessionId: sessions[0] })).error.code).toBe(-32601);
    }
    expect(writers.writers.flatMap((w) => w.calls)).toEqual([]);
    c.ws.close();
  });
});

describe('limits and access', () => {
  it('checks scopes and read-only before any writer or terminal', async () => {
    const { port, sessions, writers } = await setup();
    const blind = connectClient(port, { scope: { scopes: ['terminals'] } });
    const r = await blind.call('sessions.get', { sessionId: sessions[0] });
    expect(JSON.stringify(r.error)).toContain('missing_scope');
    const ticket = connectClient(port, { scope: { sessionIds: [sessions[0]], readOnly: true } });
    const ro = await ticket.call('terminals.open', { sessionId: sessions[0] });
    expect(JSON.stringify(ro.error)).toContain('read_only');
    expect(writers.writers.flatMap((w) => w.calls)).toEqual([]);
    blind.ws.close();
    ticket.ws.close();
  });

  it('closes with 4001 when the key is revoked, and when the credential expires', async () => {
    const { port, host } = await setup();
    const c = connectClient(port, { keyId: 'ak_revoked00000' });
    await c.next((m) => m.method === 'ready');
    host.push({ t: 'revoked', keyId: 'ak_revoked00000' });
    expect((await c.closed).code).toBe(4001);
    const t = connectClient(port, { scope: { until: Date.now() + 300 } });
    expect((await t.next((m) => m.method === 'ready')).params.expiresInMs).toBeLessThanOrEqual(300);
    expect((await t.closed).code).toBe(4001);
  });
});
