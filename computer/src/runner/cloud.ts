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
// about 40 ms each turn (work 211). It is Node's own `fetch` with Node's own
// connection pool, told only to keep an unused connection longer than its 4 s.
// Invariants of the kept connection: it is this side that closes an unused
// one, before the edge would; a call whose connection was reset before any
// answer is sent once more, only when sending twice cannot land twice (a GET,
// or a write with its Idempotency-Key), and within the same time limit, so it
// never waits longer.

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
/** The connection was closed by the other side before it answered: `fetch`'s `cause.code`. */
const GONE = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

/**
 * The connection pool of Node's own `fetch`, made again with another idle time. Node bundles undici and gives no
 * documented name for its `Agent`; the one `fetch` uses is on this symbol once a `fetch` has been made (of anything:
 * here of an empty `data:` URL, which touches no network). The package from npm is no substitute: its `Agent` is
 * refused by Node's `fetch` when their versions differ, and loading its own `fetch` costs each runner about 30 ms.
 * Undefined when a Node has no such handle: `fetch` then keeps its 4 s (cloud.test.ts fails on that Node).
 */
export async function keptPool(idleMs: number): Promise<object | undefined> {
  try {
    await fetch('data:,');
    const Agent = (globalThis as Record<symbol, any>)[Symbol.for('undici.globalDispatcher.1')]?.constructor;
    if (typeof Agent !== 'function' || Agent === Object) return undefined;
    // `keepAliveMaxTimeout`: a server that names its own idle time is believed only up to ours.
    return new Agent({ keepAliveTimeout: idleMs, keepAliveMaxTimeout: idleMs });
  } catch {
    return undefined;
  }
}

/** Node's `fetch` on a pool that keeps an unused connection `idleMs`, with the one resend described at the top. */
export function keptFetch(idleMs = KEPT_IDLE_MS): typeof fetch {
  let pool: Promise<object | undefined> | undefined; // made at the first call: a runner that calls nothing makes none
  return (async (url: URL, init: RequestInit = {}) => {
    const o = { ...init, dispatcher: await (pool ??= keptPool(idleMs)) } as RequestInit;
    try {
      return await fetch(url, o);
    } catch (e: any) {
      const safe = init.method === 'GET' || 'idempotency-key' in ((init.headers ?? {}) as Record<string, string>);
      if (!safe || init.signal?.aborted || !GONE.has(e?.cause?.code)) throw e;
      return fetch(url, o);
    }
  }) as typeof fetch;
}

export function cloudApi(o: { key: (refused?: string) => Promise<CloudKey>; fetch?: typeof fetch; now?: () => number }): CloudApi {
  const now = o.now ?? Date.now;
  const doFetch = o.fetch ?? keptFetch();
  let held: Promise<CloudKey> | undefined;
  /** The asking under way: calls that find no usable key together wait for one answer of the host's. */
  let asking: Promise<CloudKey> | undefined;
  const key = async (refused?: string): Promise<CloudKey> => {
    const k = held && (await held.catch(() => undefined));
    if (k && k.token !== refused && Date.parse(k.expiresAt) - now() > 5 * 60_000) return k;
    // An asking begun without this refusal may answer with the refused key again: then it is asked once more, naming it.
    const joined = asking && (await asking);
    if (joined && joined.token !== refused) return joined;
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
