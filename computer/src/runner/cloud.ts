// The runner's calls to the public API (work 118, section 41): an agent's
// tools that reach the cloud are HTTP calls with the session's own one-hour
// key, so an agent is an API caller like any other. The key comes from the
// runner's token socket, as bin/opencomputer gets it (kind `opencomputer`:
// the host knows the session from which socket is asked, and the key is bound
// to that session).
//
// Invariants: the key is never logged or returned; it is asked again 5 minutes
// before it expires, and after a 401, naming the refused key so the host drops
// it too instead of giving it again; a mutation carries the tool call's id as
// its Idempotency-Key, so a retried tool call lands once.
//
// The connection to the API is kept between calls (`keptFetch`): a turn's
// start reads Org through it, and a new TCP and TLS connection cost that read
// about 40 ms each turn (work 211). Invariants of the kept connection: it is
// this side that closes an unused one, before the edge would; a call that
// finds its kept connection already gone is sent once more on a new one, only
// when sending twice cannot land twice (a GET, or a write with its
// Idempotency-Key), and within the same time limit, so it never waits longer.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** The public API's prefix on the key's `apiUrl`, the edge's `COMPUTER_API_PREFIX` (spec 34.2). */
const API_PREFIX = '/api/managed-agents/computer';

export interface CloudKey {
  token: string;
  expiresAt: string;
  apiUrl?: string;
}

export interface CloudCall {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** The Idempotency-Key of a write. */
  key?: string;
  /** Milliseconds before the call is abandoned; default 30 s (a device start waits for Limrun). */
  timeout?: number;
  /** More request headers: a tool call's anchor (anchor.ts). Never the authorization or the key's. */
  headers?: Record<string, string>;
}

/** An API error: `code` is the API's (`refused`, `not_found`, …), `reason` its reason when it gave one. */
export class CloudError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly reason?: string, readonly body?: any) {
    super(message);
  }
}

export interface CloudApi {
  /** `path` below the edge's `/api/managed-agents/computer` (spec 34.2), e.g. `/sessions`; resolves with the reply's JSON (null for an empty one). */
  call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, o?: CloudCall): Promise<any>;
  /** The app's origin, the key's `apiUrl` (the app serves the public API): what a link to a thread starts with. */
  origin?(): Promise<string>;
  /** Asks for the session's key now, so the first call does not wait for the host to mint it. Never throws: a call asks again. */
  ready?(): void;
}

/** One JSON line to the token socket, one back. `refused`: the key a call was just refused with. */
export function askKey(socket: string, refused?: string): Promise<CloudKey> {
  return new Promise((resolve, reject) => {
    const c = net.connect(socket);
    let buf = '';
    c.setTimeout(20_000, () => c.destroy(new Error('no key from the host within 20 s')));
    c.on('connect', () => c.write(`${JSON.stringify({ kind: 'opencomputer', refused })}\n`));
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      c.end();
      try {
        const m = JSON.parse(buf.slice(0, i));
        if (typeof m?.token !== 'string') return reject(new Error(m?.error ?? 'the host gave no key'));
        resolve(m);
      } catch {
        reject(new Error('the host gave no key'));
      }
    });
    c.on('error', reject);
    c.on('close', () => reject(new Error('the host gave no key')));
  });
}

/** How long an unused connection is kept: past the ordinary gap between two turns, and short of the 400 s after which Cloudflare closes its side. */
export const KEPT_IDLE_MS = 300_000;
/** Statuses a `Response` takes no body with. */
const BODILESS = new Set([204, 205, 304]);
/** The kept connection was closed by the other side as this request went out on it. */
const GONE = new Set(['ECONNRESET', 'EPIPE']);

/**
 * `fetch` for the API's JSON calls, over Node's own keep-alive agents: what `cloudApi` sends (method, headers, a
 * string body, a signal) and reads (status, text). No redirects followed, no compression asked for. It names itself
 * as Node's `fetch` did, and a call past its time limit fails with the signal's reason, as there.
 */
export function keptFetch(idleMs = KEPT_IDLE_MS): typeof fetch {
  // `timeout`: Node's agent closes a free socket that stays unused this long. Free sockets do not hold the process open.
  const kept = { keepAlive: true, timeout: idleMs, maxFreeSockets: 4 };
  const agents = { 'http:': new http.Agent(kept), 'https:': new https.Agent(kept) };
  const send = (url: URL, init: RequestInit, again: boolean): Promise<Response> =>
    new Promise((resolve, reject) => {
      const headers = { 'user-agent': 'node', accept: '*/*', ...(init.headers as Record<string, string>) };
      const web = url.protocol === 'http:' ? ('http:' as const) : ('https:' as const);
      const req = (web === 'http:' ? http : https).request(url, { agent: agents[web], method: init.method, headers, signal: init.signal ?? undefined }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (d: Buffer) => parts.push(d));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 502;
          const type = res.headers['content-type'];
          resolve(new Response(BODILESS.has(status) ? null : Buffer.concat(parts), { status, headers: type ? { 'content-type': type } : {} }));
        });
      });
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (init.signal?.aborted) return reject(init.signal.reason);
        const safe = init.method === 'GET' || 'idempotency-key' in headers;
        if (again && safe && req.reusedSocket && GONE.has(e.code ?? '')) send(url, init, false).then(resolve, reject);
        else reject(e);
      });
      req.end(init.body as string | undefined);
    });
  return ((url: URL, init: RequestInit = {}) => send(new URL(url), init, true)) as typeof fetch;
}

export function cloudApi(o: { key: (refused?: string) => Promise<CloudKey>; fetch?: typeof fetch; now?: () => number }): CloudApi {
  const now = o.now ?? Date.now;
  const doFetch = o.fetch ?? keptFetch();
  let held: Promise<CloudKey> | undefined;
  /** The asking under way: calls that find no usable key together wait for one answer of the host's. */
  let asking: Promise<CloudKey> | undefined;
  const key = async (refused?: string) => {
    const k = held && (await held.catch(() => undefined));
    if (k && k.token !== refused && Date.parse(k.expiresAt) - now() > 5 * 60_000) return k;
    asking ??= (held = o.key(refused)).finally(() => (asking = undefined));
    return asking;
  };
  const once = async (method: string, path: string, c: CloudCall, k: CloudKey) => {
    if (!k.apiUrl) throw new Error('the host gave a key without its API URL');
    const url = new URL(`${k.apiUrl.replace(/\/$/, '')}${API_PREFIX}${path}`);
    for (const [name, v] of Object.entries(c.query ?? {})) if (v !== undefined) url.searchParams.set(name, String(v));
    return doFetch(url, {
      method,
      headers: {
        ...c.headers,
        authorization: `Bearer ${k.token}`,
        ...(c.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(c.key ? { 'idempotency-key': c.key } : {}),
      },
      ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
      signal: AbortSignal.timeout(c.timeout ?? 30_000),
    });
  };
  return {
    ready: () => void key().catch(() => undefined),
    async origin() {
      const k = await key();
      if (!k.apiUrl) throw new Error('the host gave a key without its API URL');
      return new URL(k.apiUrl).origin;
    },
    async call(method, path, c = {}) {
      const k = await key();
      let res = await once(method, path, c, k);
      if (res.status === 401) res = await once(method, path, c, await key(k.token));
      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // Not the API's answer (a page, a proxy's error): never read as an empty one.
        throw new CloudError(res.status, `http_${res.status}`, `the API answered ${res.status} with a body that is not JSON`);
      }
      if (res.ok) return body;
      const e = body?.error;
      const code = typeof e === 'string' ? e : (e?.code ?? `http_${res.status}`);
      throw new CloudError(res.status, code, (typeof e === 'object' && e?.message) || code, typeof e === 'object' ? e?.reason : undefined, body);
    },
  };
}
