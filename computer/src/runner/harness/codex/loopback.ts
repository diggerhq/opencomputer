// Codex speaks TCP only, and oc-modelproxy listens on a unix socket whose
// peer credentials say which runner is calling (work 077). This forwarder is
// the bridge (work 082, contract section 5): a listener on 127.0.0.1 at a
// kernel-assigned port, piping each connection byte for byte to a fresh
// connection to the proxy's socket, made by this runner process so the
// proxy's SO_PEERCRED identity is this runner's.
//
// Threat model. A port on 127.0.0.1 is open to every process on the
// computer, and through it they would reach the model as this runner (its
// session's model credential). Every session's runner, Codex and commands run as
// the same user, so nothing in Codex's environment or files is secret from
// another session: a shared key (this file's first design) was readable from
// /proc/<codex>/environ. What another session cannot fake is where it runs:
// each runner is a systemd unit, a cgroup of its own. So a connection is
// forwarded only when the kernel says a process in this runner's cgroup
// holds its other end (../../peer.ts). Processes inside the cgroup (Codex and the
// commands it runs for this session) may use it, as Claude's Bash may use
// the proxy as this runner today. Without systemd units (a laptop, tests)
// there is no such boundary, and the check is off only when the runner's
// main.ts says so (SP_CODEX_PEER_CHECK=off).
//
// Invariants:
// - it binds 127.0.0.1 only, and also refuses any peer whose address is not
//   loopback (defence if the bind ever changes);
// - with the check on, no byte is read from a connection, nor any sent to
//   the proxy, before the kernel attested its peer; an unreadable /proc or
//   cgroup refuses (fails closed);
// - either side closing or failing destroys the other; nothing outlives the
//   pair;
// - one listener per runner, created on first use and closed when the
//   process exits; a failure to listen is reported to every caller, and the
//   next caller tries again.

import net from 'node:net';
import { log } from '../../../log.js';
import { admits, type PeerCheckOptions } from '../../peer.js';

export interface Loopback {
  port: number;
  close(): void;
}

/** A forwarder from 127.0.0.1:<port> to the unix socket `socket`, for peers in this runner's cgroup. */
export function listen(socket: string, o: PeerCheckOptions): Promise<Loopback> {
  const conns = new Set<net.Socket>();
  let port = 0;
  const server = net.createServer({ pauseOnConnect: true }, (inbound) => {
    if (!admits(inbound, port, { ...o, name: 'codex loopback', likely: codexPids })) return void inbound.destroy();
    forward(inbound);
  });
  const forward = (inbound: net.Socket) => {
    const outbound = net.connect(socket);
    conns.add(inbound).add(outbound);
    const end = (why?: Error) => {
      if (why) log.warn(`codex loopback: ${why.message}`);
      inbound.destroy();
      outbound.destroy();
      conns.delete(inbound);
      conns.delete(outbound);
    };
    inbound.on('error', end).on('close', () => end());
    outbound.on('error', end).on('close', () => end());
    // pipe() carries back-pressure each way; ends propagate as half-closes, and close tears both down.
    inbound.pipe(outbound);
    outbound.pipe(inbound);
    inbound.resume();
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      server.off('error', reject);
      server.on('error', (e) => log.warn('codex loopback:', e.message));
      server.unref();
      port = (server.address() as net.AddressInfo).port;
      if (!o.peerCheck) log.warn('codex loopback: peer check off (SP_CODEX_PEER_CHECK=off): any local process can reach the model as this runner');
      resolve({
        port,
        close() {
          server.close();
          for (const c of conns) c.destroy();
          conns.clear();
        },
      });
    });
  });
}

/** This runner's live Codex app-servers: the peer check reads their fd tables first (../../peer.ts). */
export const codexPids = new Set<number>();

let shared: Promise<Loopback> | undefined;

/** This runner's one forwarder to `socket`, made on first use; closed when the process exits. */
export function loopback(socket: string, o: PeerCheckOptions): Promise<Loopback> {
  if (!shared) {
    shared = listen(socket, o);
    shared.then(
      (l) => process.once('exit', () => l.close()),
      () => (shared = undefined),
    );
  }
  return shared;
}
