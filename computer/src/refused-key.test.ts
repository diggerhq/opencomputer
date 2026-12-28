// The runner's key and the host's cache together, over a real token socket.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tokenRelay } from './host/tokens.js';
import { askKey, cloudApi } from './runner/cloud.js';
import { createTelemetry } from './telemetry/emitter.js';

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
      await Promise.all([api.call('GET', '/a'), api.call('GET', '/b')]);
      expect(sent).toEqual(['k1', 'k1', 'k1', 'k1', 'k2', 'k2']);
      expect(minted).toBe(2);
      // Whoever asks next gets the new key, and one that names the old key late does not cost the new one.
      expect((await askKey(socket)).token).toBe('k2');
      expect((await askKey(socket, 'k1')).token).toBe('k2');
      expect(minted).toBe(2);
    } finally {
      server.close();
    }
  });
});
