// Talking to a clone's guest agent (work 168; the guest side is
// deploy/vm/ci-golden/oc-ci-guest.py) over Cloud Hypervisor's hybrid vsock: the
// host connects to the VM's vsock unix socket, writes `CONNECT <port>\n`, and
// gets `OK <host port>\n` once the guest accepts. Then JSON lines both ways.
//
//   host → guest  {op:'ping'}
//                 {op:'prep', epochMs, hostname, machineId, seed}   a fresh identity
//                 {op:'run', jitConfig}                             ./run.sh --jitconfig, as user runner
//   guest → host  {t:'pong'} {t:'prepped'} {t:'out', line} {t:'exit', code} {t:'error', error}
//
// Invariants:
// - Every clone of a golden starts with the same clock, hostname, machine-id
//   and kernel RNG state; `prep` replaces all four before any job code runs.
// - The JIT config is sent once, on this connection, and is never logged.

import { randomBytes } from 'node:crypto';
import net from 'node:net';

export type GuestMsg = { t: 'pong' } | { t: 'prepped' } | { t: 'out'; line: string } | { t: 'exit'; code: number } | { t: 'error'; error: string };

export interface Identity {
  epochMs: number;
  hostname: string;
  machineId: string;
  /** 64 random bytes, base64, mixed into the guest's RNG and credited. */
  seed: string;
}

export function freshIdentity(index: number, now = Date.now()): Identity {
  return {
    epochMs: now,
    hostname: `oc-ci-${index}-${randomBytes(3).toString('hex')}`,
    machineId: randomBytes(16).toString('hex'),
    seed: randomBytes(64).toString('base64'),
  };
}

const MAX_LINE = 1024 * 1024;

/** One connection to a guest agent: send lines, await the next one. */
export class GuestConn {
  private buf = '';
  private readonly queue: GuestMsg[] = [];
  private waiter?: (m: GuestMsg | undefined) => void;
  private closed = false;

  constructor(private readonly sock: net.Socket, rest = '') {
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => this.feed(d));
    sock.on('close', () => this.end());
    sock.on('error', () => this.end());
    if (rest) this.feed(rest);
  }

  private feed(d: string) {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m: GuestMsg;
      try {
        m = JSON.parse(line);
      } catch {
        m = { t: 'error', error: `not a JSON line from the guest: ${line.slice(0, 200)}` };
      }
      this.push(m);
    }
    if (this.buf.length > MAX_LINE) {
      this.push({ t: 'out', line: this.buf.slice(0, MAX_LINE) });
      this.buf = '';
    }
  }

  private push(m: GuestMsg) {
    const w = this.waiter;
    if (w) {
      this.waiter = undefined;
      w(m);
    } else this.queue.push(m);
  }

  private end() {
    if (this.closed) return;
    this.closed = true;
    const w = this.waiter;
    this.waiter = undefined;
    w?.(undefined);
  }

  send(msg: object) {
    this.sock.write(`${JSON.stringify(msg)}\n`);
  }

  /** The next message; undefined when the connection closed. Rejects after `timeoutMs`. */
  next(timeoutMs: number): Promise<GuestMsg | undefined> {
    const m = this.queue.shift();
    if (m) return Promise.resolve(m);
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiter = undefined;
        reject(new Error(`the guest said nothing for ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.waiter = (x) => (clearTimeout(t), resolve(x));
    });
  }

  close() {
    this.sock.destroy();
    this.end();
  }
}

/** Connect to guest `port` through the VM's vsock socket at `path`; rejects when the guest does not accept in `timeoutMs`. */
export function connectGuest(path: string, port: number, timeoutMs: number): Promise<GuestConn> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(path);
    let head = '';
    const fail = (e: Error) => (clearTimeout(t), sock.destroy(), reject(e));
    const t = setTimeout(() => fail(new Error(`vsock ${path}:${port}: no OK in ${timeoutMs} ms`)), timeoutMs);
    sock.once('error', fail);
    sock.once('close', () => fail(new Error(`vsock ${path}:${port}: closed before OK (is the guest agent listening?)`)));
    sock.once('connect', () => sock.write(`CONNECT ${port}\n`));
    const onData = (d: Buffer) => {
      head += d.toString('utf8');
      const i = head.indexOf('\n');
      if (i < 0) {
        if (head.length > 256) fail(new Error(`vsock ${path}:${port}: bad handshake`));
        return;
      }
      sock.off('data', onData);
      if (!/^OK \d+$/.test(head.slice(0, i).trim())) return fail(new Error(`vsock ${path}:${port}: handshake said ${head.slice(0, i).slice(0, 80)}`));
      clearTimeout(t);
      sock.removeAllListeners('error');
      sock.removeAllListeners('close');
      resolve(new GuestConn(sock, head.slice(i + 1)));
    };
    sock.on('data', onData);
  });
}

/** Retry `connectGuest` until it answers a ping or `timeoutMs` passes (the guest agent may still be waking). */
export async function reachGuest(path: string, port: number, timeoutMs: number, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<GuestConn> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const g = await connectGuest(path, port, Math.min(5000, Math.max(deadline - Date.now(), 1)));
      g.send({ op: 'ping' });
      const m = await g.next(Math.min(5000, Math.max(deadline - Date.now(), 1)));
      if (m?.t === 'pong') return g;
      g.close();
      last = new Error(`the guest answered ping with ${JSON.stringify(m)}`);
    } catch (e) {
      last = e;
    }
    await sleep(200);
  }
  throw new Error(`guest agent not reachable in ${Math.round(timeoutMs / 1000)} s: ${(last as Error)?.message ?? last}`);
}
