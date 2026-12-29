// The control-socket client against a stand-in proxy that says the proxy's
// golden hello (computer/modelproxy/testdata/control). model-access.test.ts
// runs the real binary.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lines } from '../ipc.js';
import { type ModelProxy, modelProxy, type ProxyHooks } from './model-proxy.js';

const GOLDEN = path.resolve(import.meta.dirname, '../../modelproxy/testdata/control');
const golden = (name: string) => JSON.parse(readFileSync(path.join(GOLDEN, `${name}.json`), 'utf8'));

/** A fake proxy: a control socket that records frames and lets the test answer. */
function fakeProxy(o: { hello?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  const sockPath = path.join(dir, 'control.sock');
  const got: Record<string, unknown>[] = [];
  let conn: net.Socket | undefined;
  let conns = 0;
  const server = net.createServer((c) => {
    conn = c;
    conns++;
    lines(c, (m) => got.push(m));
    if (o.hello !== false) c.write(`${JSON.stringify(golden('hello'))}\n`);
  });
  server.listen(sockPath);
  return {
    sockPath,
    got,
    get conns() {
      return conns;
    },
    say: (m: object) => conn?.write(`${JSON.stringify(m)}\n`),
    drop: () => conn?.destroy(),
    close: () => new Promise<void>((r) => (conn?.destroy(), server.close(() => (rmSync(dir, { recursive: true, force: true }), r())))),
  };
}

const hooks = (): ProxyHooks & { calls: Record<string, unknown[]> } => {
  const calls: Record<string, unknown[]> = { hello: [], changed: [], observed: [], event: [] };
  return {
    calls,
    hello: (h) => calls.hello.push(h),
    changed: (u) => calls.changed.push(u),
    observed: (m) => calls.observed.push(m),
    event: (e) => calls.event.push(e),
  };
};

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

function start(o: { hello?: boolean } = {}, opts = {}) {
  const fake = fakeProxy(o);
  const h = hooks();
  const p = modelProxy(fake.sockPath, h, opts);
  cleanup.push(fake.close, () => p.stop());
  return { fake, h, p };
}

const upWithin = (p: ModelProxy, up = true) => vi.waitFor(() => expect(p.up).toBe(up), { timeout: 3000 });

describe('model proxy control client (golden frames)', () => {
  it('settles pending binds and requests when the connection goes, and says hello again after a redial', async () => {
    const { fake, h, p } = start();
    await upWithin(p);
    const b = p.bind({ caller: 'c', sessionKey: 's', mode: 'refuse', reason: 'r' });
    const r = p.request({ id: 'x', profile: 'p', vars: {}, method: 'GET', path: '/' });
    await vi.waitFor(() => expect(fake.got.length).toBe(3));
    fake.drop();
    expect(await b).toEqual({ bound: false, code: 'proxy_unavailable' });
    expect(await r).toEqual({ id: 'x', error: 'proxy_unavailable' });
    await vi.waitFor(() => expect(h.calls.hello).toHaveLength(2), { timeout: 3000 });
    expect(p.hello?.placeholder).toBe('ssh-placeholder');
  });
});
