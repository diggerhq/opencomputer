// Which run directory a helper container gets, and so which token socket its git can reach: the only credential there is
// in a helper (scripts.ts, podman-args.ts `helperArgs`).
//
// Invariants:
// - A person's helpers share one, `$SP_RUN/helper`: its socket gives tokens for the organization's repositories and the
//   credentials of its memory and thread mirrors (tokens.ts `serveHelper`).
// - A published bot's helpers have the bot's own, `$SP_RUN/helper-bots/<folder>`, with a socket that answers for that bot
//   only (`serveBotHelper`; design 031, section 3.2). It is beside the shared one, never inside it: every person's helper
//   mounts the whole of that.
// - A bot's socket listens before its helper starts. One that could not be opened fails that helper, and the next tries
//   again; no bot's helper falls back to the shared one.
// - It is closed when the bot's folder holds no thread any more (`forget`; host.ts), and opened again by its next helper.

import { once } from 'node:events';
import { chmodSync, mkdirSync } from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { isBotDir } from '../../../contracts/host/subject.js';

export interface HelperRunsDeps {
  /** HOST_RUN. */
  run: string;
  /** Serve the people's token socket. */
  serve(socket: string): net.Server;
  /** Serve the token socket of the bot whose folder is `dir`. */
  serveBot(socket: string, dir: string): net.Server;
}

const SOCKET = 'token.sock';

/** The people's helpers' run directory; deploy/vm/sp-host.sh makes it. */
export const sharedHelperRun = (run: string) => path.join(run, 'helper');

export function helperRuns(d: HelperRunsDeps) {
  const servers = new Set<net.Server>();
  /** By bot's folder: its run directory and server, once the socket listens. */
  const bots = new Map<string, Promise<{ own: string; server: net.Server }>>();
  /** By bot's folder: its socket being closed. Closing removes the socket's file, so the next one waits for it. */
  const closing = new Map<string, Promise<void>>();

  async function open(dir: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(dir)) throw new Error(`not a published bot's folder: ${dir}`);
    const all = path.join(d.run, 'helper-bots');
    const own = path.join(all, dir);
    await closing.get(dir);
    // 02750, as tokens.ts `freshTokenDir`: only the host writes there, and the runners' user reaches the socket by its group.
    for (const x of [all, own]) mkdirSync(x, { recursive: true }), chmodSync(x, 0o2750);
    const server = d.serveBot(path.join(own, SOCKET), dir);
    await once(server, 'listening');
    servers.add(server);
    return { own, server };
  }

  return {
    /** The run directory of a helper on `person`'s clones (`person.dir`). */
    async of(person: string): Promise<string> {
      if (!isBotDir(person)) return sharedHelperRun(d.run);
      const known = bots.get(person);
      if (known) return (await known).own;
      const opening = open(person);
      bots.set(person, opening);
      opening.catch(() => bots.get(person) === opening && bots.delete(person));
      return (await opening).own;
    },
    /** No thread is left in `person`'s folder: a bot's socket is closed. Nothing for a person's, whose socket is everybody's. */
    forget(person: string): void {
      const known = bots.get(person);
      if (!known) return;
      bots.delete(person);
      const gone = known.then(({ server }) => (servers.delete(server), void server.close()), () => {})
        .finally(() => closing.get(person) === gone && closing.delete(person));
      closing.set(person, gone);
    },
    /** Open the people's socket, at the host's start. `close` ends it and every bot's. */
    serve(): { close(): void } {
      servers.add(d.serve(path.join(sharedHelperRun(d.run), SOCKET)));
      return { close: () => { for (const s of servers) s.close(); } };
    },
  };
}
