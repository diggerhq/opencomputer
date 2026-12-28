// The runner's key and the host's cache together, over a real token socket.
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokenRelay } from './host/tokens.js';
import { askKey, cloudApi } from './runner/cloud.js';
import { createTelemetry } from './telemetry/emitter.js';

/** Later than the minute in which the host keeps a key whoever says it was refused. */
const later = () => {
  const at = Date.now() + 61_000;
  vi.spyOn(Date, 'now').mockImplementation(() => at);
};
afterEach(() => vi.restoreAllMocks());

describe('a refused session key', () => {
  it('is dropped by the host too: one new key, shared by the calls refused together', async () => {
    const tm = createTelemetry({ service: 'host', version: 'v', region: 'r', send: () => {} });
    let minted = 0;
    const relay = tokenRelay((m) => {
      queueMicrotask(() => relay.answer({ id: m.id, result: { token: `k${++minted}`, expiresAt: new Date(Date.now() + 3600_000).toISOString(), apiUrl: 'https://api.test' } }));
      return true;
    }, tm);
    const socket = path.join(mkdtempSync(path.join(tmpdir(), 'cloud-')), 'token.sock');
    const server = relay.serve(socket, () => 'cs_a');
    await new Promise((r) => server.once('listening', r));
    try {
      const works = new Set(['k1']);
      const sent: string[] = [];
      const api = cloudApi({
        key: (refused) => askKey(socket, refused),
        fetch: (async (_: URL, init: any) => {
          const k = init.headers.authorization.slice('Bearer '.length);
          sent.push(k);
          return new Response('{}', { status: works.has(k) ? 200 : 401 });
        }) as never,
      });
      await api.call('GET', '/a');
      await api.call('GET', '/a');
      expect(minted).toBe(1);

      works.clear();
      works.add('k2');
      later();
      await Promise.all([api.call('GET', '/a'), api.call('GET', '/b')]);
      expect(sent).toEqual(['k1', 'k1', 'k1', 'k1', 'k2', 'k2']);
      expect(minted).toBe(2);
      // Whoever asks next gets the new key, and one that names the old key late does not cost the new one.
      expect((await askKey(socket)).token).toBe('k2');
      expect((await askKey(socket, 'k1')).token).toBe('k2');
      expect(minted).toBe(2);
      // Code in the session cannot have a key minted per ask: not by calling a new key refused, not by varying the ask.
      expect((await askKey(socket, 'k2')).token).toBe('k2');
      const c = net.connect(socket, () => c.write(`${JSON.stringify({ kind: 'opencomputer', repos: ['a/b'], refused: 'k1' })}\n`));
      let got = '';
      await new Promise((r) => c.on('data', (d) => (got += d)).on('end', r));
      expect(JSON.parse(got).token).toBe('k2');
      expect(minted).toBe(2);
      later();
      expect((await askKey(socket, 'k2')).token).toBe('k3');
    } finally {
      server.close();
    }
  });
});
