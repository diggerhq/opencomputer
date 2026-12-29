// GitHub tokens for sessions, relayed through the host (work 045), one-hour
// OpenComputer keys for the opencomputer shim (work 067, kind 'opencomputer'),
// and push credentials for the organization's automations repository (kind
// 'automation-repo'), its memory repository ('memory-repo', work 170) and, for
// the helpers only, the private mirror of one of its repositories ('thread-mirror', work 183): the git credential helper and the shims ask on the host's token socket, runners
// ask over their own sockets, and the host asks the gateway once per session
// and repository set, caching the answer until 5 minutes before it expires.
//
// The session a token is for is the host's word, never the asker's (work 080):
// each runner has its own token socket in a directory only the host writes, and
// the host names the session it serves. The shared socket names none.
// The helper containers' socket (work 103) serves no session either, and only
// GitHub tokens for repositories of the workspace definition: a helper runs
// git on clones a session can write. A published bot's helpers have a socket of
// their own (sandbox/helper-runs.ts): GitHub tokens for that bot's repositories,
// each asked for in the name of a live session of the bot. Asked in nobody's name,
// the gateway would answer with a token of the organization's owner.
//
// Invariants: a request times out after 15 s; a failed request is not cached.
// A request the gateway cannot answer now (no link when it is made, or the link
// closed before its answer) is held and sent on the next `welcome`, the same id
// again: a mint is safe to ask twice, and the closed link's answer cannot come.
// One held longer than 5 s fails "gateway not connected": a redial takes about
// a second, and no asker retries (the git helper exits 1). The 5 s count from
// the host's first dial: a runner adopted at boot can ask before it, and boot
// can take longer than that. So the one pending
// answer the askers of a key share is never one that cannot come. A cached OpenComputer key
// an asker says was refused (`refused`, after a 401) is dropped, only when it is
// that very key: the next ask mints one, and askers refused together share it.
// A session cannot make the gateway mint a key per ask: there is one cached key
// per session whatever else the ask says, and a key younger than a minute is
// not dropped. Tokens are never logged.

import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { type GitHubToken, HOST_RUN, HOST_TOKEN_SOCKET, RUNNER_TOKEN_DIR, type TokenKind } from '../protocol.js';
import type { HostToGateway } from '../gateway-protocol.js';
import { type RunRoot, lines, tokenSocketFor } from '../ipc.js';
import type { Telemetry } from '../telemetry/emitter.js';
import { traceFields } from './trace.js';

export interface TokenRelay {
  /** A token from the gateway, cached until 5 minutes before it expires. `refused`: a token that no longer works, not given again. */
  request(sessionId?: string, repos?: string[], kind?: TokenKind, history?: string, refused?: string): Promise<GitHubToken>;
  /** The gateway's `token` answer. */
  answer(m: { id: string; result?: GitHubToken; error?: string }): void;
  /** The gateway said `welcome`: every request without an answer is sent, the held ones for the first time. */
  linked(): void;
  /** The link closed: what was sent on it gets no answer, and is held as if not sent. */
  unlinked(): void;
  /** The host dials for the first time: the hold of every request made before it starts now. */
  dialing(): void;
  /**
   * Listen on a token socket: one JSON line in ({repos?, kind?, refused?}), one out ({token, expiresAt} | {error}).
   * `session`: the session asking, for a runner's own socket; a session named in the request is ignored.
   */
  serve(socket: string, session?: () => string | undefined): net.Server;
  /**
   * A runner's own token socket below its run root (`tokenSocketFor`); `session` is the host's word for who asks.
   * Idempotent per id; the caller closes it when the runner is gone. The directory is the caller's to make (`freshTokenDir`).
   * In a sandbox's run root (work 103) it also makes `token.sock` a relative link to it, so the helpers find it under the
   * name they know; at HOST_RUN that name is the host's shared token socket and stays.
   */
  serveRunner(run: RunRoot, id: string, session: () => string | undefined): { close(): void };
  /**
   * The helper containers' token socket: GitHub tokens only, for no session, and only for repositories among
   * `allowed()` (`owner/name` of each repository in the workspace definition). A request naming none is refused.
   * Besides, while `memory()`, the organization memory's credential (`memory-repo`, work 170), which every session
   * of the organization gets anyway; never a person's (`user-memory-repo`).
   */
  serveHelper(socket: string, allowed: () => string[], memory?: () => boolean): net.Server;
  /**
   * The token socket of one published bot's helper containers: GitHub tokens only, only for repositories among `allowed()`
   * (the bot's list now), and only in the name of `session()`, a live session of that bot; refused while it has none.
   */
  serveBotHelper(socket: string, allowed: () => string[], session: () => string | undefined): net.Server;
}

/**
 * Empty and make again the directory of a run root's token sockets, once at host start. Only the host writes there,
 * so a session cannot put its own socket in another's place; 02750 keeps SP_RUN's setgid group on the sockets, so
 * runners running as another user (work 077) can still reach their own.
 */
export function freshTokenDir(run: RunRoot) {
  const dir = path.dirname(tokenSocketFor(run, 'x'));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o2750);
  return dir;
}

/** Kinds a session may ask for besides GitHub tokens: org-wide credentials the gateway mints for the organization. */
const ORG_KINDS = new Set<unknown>(['opencomputer', 'automation-repo', 'memory-repo'] satisfies TokenKind[]);
/** How old a cached key is before `refused` drops it: a key the API still refuses when new is not cured by another. */
const REFUSED_AFTER_MS = 60_000;
/** How long a request waits for a link to send it on: several redials (the first comes within 1.25 s). */
export const HOLD_MS = 5000;

/** `ask` sends to the gateway and returns false when it is not connected. */
export function tokenRelay(ask: (m: Extract<HostToGateway, { t: 'token' }>) => boolean, tm: Telemetry): TokenRelay {
  /** The runners' sockets being served, by path. */
  const served = new Map<string, { close(): void }>();
  const waiters = new Map<string, (m: { result?: GitHubToken; error?: string }) => void>();
  /** Every request without an answer, by id: how to send it, and how to hold it while there is no link to send it on. */
  const pending = new Map<string, { send(): void; hold(): void }>();
  const tokens = new Map<string, Promise<GitHubToken>>();
  /** The token of each cached answer that has come and when, under the same key: what a `refused` one is compared with. */
  const values = new Map<string, { token: string; at: number }>();
  const drop = (k: string) => (values.delete(k), tokens.delete(k));
  let dialed = false;

  function request(sessionId?: string, repos?: string[], kind: TokenKind = 'github', history?: string, refused?: string): Promise<GitHubToken> {
    const names = traceFields({ sessionId: sessionId ?? '' });
    const k = `${kind}|${sessionId ?? ''}|${[...(repos ?? [])].sort().join(',')}|${history ?? ''}`;
    const data = { repos: repos?.length ?? 0, kind };
    const had = values.get(k);
    if (refused && had?.token === refused && Date.now() - had.at >= REFUSED_AFTER_MS) drop(k);
    const cached = tokens.get(k);
    if (cached) {
      tm.emit('token.minted', { ...names, duration_ms: 0, data: { ...data, cache_hit: true } });
      return cached;
    }
    const minted = tm.start('token.minted', { ...names, data: { ...data, cache_hit: false } });
    const id = randomUUID();
    const p = new Promise<GitHubToken>((resolve, reject) => {
      let held: NodeJS.Timeout | undefined;
      const settle = () => (clearTimeout(timer), clearTimeout(held), waiters.delete(id), pending.delete(id));
      const timer = setTimeout(() => (settle(), reject(new Error('token request timed out'))), 15_000);
      waiters.set(id, (m) => {
        settle();
        m.result ? resolve(m.result) : reject(new Error(m.error ?? 'no token'));
      });
      const hold = () => void (dialed && (held ??= setTimeout(() => (settle(), reject(new Error('gateway not connected'))), HOLD_MS)));
      let sent = false; // on the link there is now: a `welcome` does not ask a second time what went out just before it
      const send = () => {
        if (sent) return;
        if (!ask({ t: 'token', id, ...(sessionId && { sessionId }), repos, ...(kind !== 'github' && { kind }), ...(history && { history }) })) return hold();
        sent = true;
        clearTimeout(held);
        held = undefined;
      };
      pending.set(id, { send, hold: () => ((sent = false), hold()) });
      send();
    });
    tokens.set(k, p);
    p.then(
      (t) => {
        minted.end({ outcome: 'completed' });
        values.set(k, { token: t.token, at: Date.now() });
        setTimeout(() => tokens.get(k) === p && drop(k), Date.parse(t.expiresAt) - Date.now() - 5 * 60_000).unref();
      },
      (e) => {
        minted.end({ outcome: 'failed', error_type: /timed out/.test(String(e?.message)) ? 'timeout' : 'socket' });
        drop(k);
      },
    );
    return p;
  }

  const slug = (r: string) => r.toLowerCase().replace(/\.git$/, '');
  /** The repositories a helper names. Throws when there is none, or one that is not among `allowed`. */
  function granted(sent: unknown, allowed: string[]): string[] {
    const may = new Set(allowed.map(slug));
    const repos = Array.isArray(sent) ? sent.filter((r): r is string => typeof r === 'string') : [];
    if (!repos.length || !repos.every((r) => may.has(slug(r)))) throw new Error('not a repository of this workspace');
    return repos;
  }

  const relay: TokenRelay = {
    request,
    answer: (m) => waiters.get(m.id)?.(m),
    linked() {
      for (const r of [...pending.values()]) r.send();
    },
    unlinked() {
      for (const r of [...pending.values()]) r.hold();
    },
    dialing() {
      dialed = true;
      for (const r of [...pending.values()]) r.hold();
    },
    serveRunner(run, id, session) {
      const socket = tokenSocketFor(run, id);
      const open = served.get(socket);
      if (open) return open;
      const server = relay.serve(socket, session);
      if (path.resolve(run) !== path.resolve(HOST_RUN)) {
        const link = path.join(run, HOST_TOKEN_SOCKET);
        rmSync(`${link}.tmp`, { force: true });
        symlinkSync(path.join(RUNNER_TOKEN_DIR, `${id}.sock`), `${link}.tmp`);
        renameSync(`${link}.tmp`, link);
      }
      const handle = { close: () => void (served.get(socket) === handle && (served.delete(socket), server.close())) };
      served.set(socket, handle);
      return handle;
    },
    serve: (socket, session) =>
      listen(socket, (req) =>
        // An organization's credential names no repository: one cached answer per session, whatever the ask adds.
        ORG_KINDS.has(req.kind)
          ? request(session?.() || undefined, undefined, req.kind, undefined, req.kind === 'opencomputer' ? req.refused : undefined)
          : request(session?.() || undefined, req.repos),
      ),
    serveHelper: (socket, allowed, memory = () => false) =>
      listen(socket, async (req) => {
        // The organization's memory (work 170) is org-wide, as the clones of its repositories: never a person's.
        if (req.kind === 'memory-repo' && memory()) return request(undefined, undefined, 'memory-repo');
        if (req.kind !== undefined && req.kind !== 'github' && req.kind !== 'thread-mirror') {
          throw new Error('this socket gives GitHub tokens, thread mirrors\' and the organization memory\'s credential only');
        }
        const repos = granted(req.repos, allowed());
        // Work 183: the private mirror of one repository, for ws-snapshot.sh. Only helpers get it: it holds every thread's unfinished work.
        if (req.kind === 'thread-mirror') {
          if (repos.length !== 1) throw new Error('a thread mirror is for one repository');
          return request(undefined, [slug(repos[0]!)], 'thread-mirror');
        }
        return request(undefined, repos, 'github');
      }),
    serveBotHelper: (socket, allowed, session) =>
      listen(socket, async (req) => {
        if (req.kind !== undefined && req.kind !== 'github') throw new Error("a published bot's helper gets GitHub tokens only");
        const repos = [...new Set(granted(req.repos, allowed()).map(slug))]; // one spelling, once: one answer in the cache
        const own = session();
        if (!own) throw new Error('this published bot has no session to ask a token for');
        return request(own, repos);
      }),
  };
  /** One JSON line in, one out: `answer`'s token, or its error's message. */
  function listen(socket: string, answer: (req: { repos?: string[]; kind?: TokenKind; refused?: string }) => Promise<GitHubToken>) {
    rmSync(socket, { force: true });
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      lines(sock, async (req: { repos?: string[]; kind?: TokenKind; refused?: string }) => {
        const res = await Promise.resolve().then(() => answer(req ?? {})).catch((e) => ({ error: String(e?.message ?? e) }));
        sock.end(JSON.stringify(res) + '\n');
      });
    });
    // 0660: runners reach it through the group of SP_RUN (setgid), also when they run as another user (work 077).
    server.listen(socket, () => chmodSync(socket, 0o660));
    return server;
  }
  return relay;
}
