import { mkdtemp } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { connectGuest, freshIdentity, reachGuest } from './guest.js';

const servers: net.Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A fake Cloud Hypervisor vsock socket with a guest agent behind it. */
async function fakeVsock(onLine: (msg: Record<string, unknown>, send: (m: object) => void) => void, handshake = 'OK 1073741824\n') {
  const sock = path.join(await mkdtemp(path.join(tmpdir(), 'oc-ci-vsock-')), 'vsock.sock');
  const server = net.createServer((c) => {
    let buf = '';
    let open = false;
    c.on('data', (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!open) {
          expect(line).toBe('CONNECT 1024');
          open = true;
          c.write(handshake);
          continue;
        }
        onLine(JSON.parse(line), (m) => c.write(`${JSON.stringify(m)}\n`));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(sock, r));
  return sock;
}

describe('guest channel', () => {
  it('handshakes, then exchanges JSON lines', async () => {
    const sock = await fakeVsock((m, send) => {
      if (m.op === 'ping') send({ t: 'pong' });
      if (m.op === 'run') {
        send({ t: 'out', line: 'Listening for Jobs' });
        send({ t: 'exit', code: 0 });
      }
    });
    const g = await reachGuest(sock, 1024, 2000);
    g.send({ op: 'run', jitConfig: 'x' });
    expect(await g.next(1000)).toEqual({ t: 'out', line: 'Listening for Jobs' });
    expect(await g.next(1000)).toEqual({ t: 'exit', code: 0 });
    g.close();
    expect(await g.next(1000)).toBeUndefined();
  });

  it('fails on a refused handshake and times out on silence', async () => {
    const refused = await fakeVsock(() => {}, 'ERR no listener\n');
    await expect(connectGuest(refused, 1024, 1000)).rejects.toThrow(/handshake/);
    const silent = await fakeVsock(() => {});
    const g = await connectGuest(silent, 1024, 1000);
    await expect(g.next(50)).rejects.toThrow(/said nothing/);
    g.close();
  });

  it('retries until the guest is there, then gives up', async () => {
    const missing = path.join(tmpdir(), `oc-ci-none-${process.pid}.sock`);
    await expect(reachGuest(missing, 1024, 300, () => new Promise((r) => setTimeout(r, 20)))).rejects.toThrow(/not reachable/);
  });

  it('makes a fresh identity per clone', () => {
    const a = freshIdentity(1, 1000);
    const b = freshIdentity(1, 1000);
    expect(a.epochMs).toBe(1000);
    expect(a.machineId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.hostname).toMatch(/^oc-ci-1-[0-9a-f]{6}$/);
    expect(a.machineId).not.toBe(b.machineId);
    expect(Buffer.from(a.seed, 'base64')).toHaveLength(64);
  });
});
