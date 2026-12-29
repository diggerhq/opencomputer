// The connectors' endpoint on this machine (design 032, section 4): one MCP
// server, the same for both harnesses, whose tools are those of every
// connection granted to the session. It adds the session's key and forwards
// a call to the platform, which holds the credentials, checks the grant at
// every call and speaks to the remote servers. A new grant changes this
// server's list, never a harness's configuration.
//
// Only a call is forwarded. The handshake and a list are answered from the
// runner's own copy of the platform's list (`last`), so a harness starts the
// same, and as fast, whatever the platform does. With the list the platform
// sends a text that names the connected services: the harnesses defer these
// tools, and the text, as the server's `instructions`, tells the model what
// there is to search for.
//
// It also knows which list each harness was given: every start of a harness
// has an address of its own (`link`), and the first list answered there is
// what that harness holds, until it is told to list again (`relist`). Before
// a turn, `drift` compares that with the platform's list now. Neither harness
// can be asked instead: Claude Code reports names without schemas, and Codex
// keeps its first list whatever it is told (work 218's trials).
//
// Invariants:
// - a caller names no destination and no header of the forwarded request
//   beyond FORWARDED, and what it sends as authorization is dropped; the key
//   is never answered or logged, nor is any tool's input or output;
// - it binds 127.0.0.1, and answers only a peer the kernel says is in this
//   runner's cgroup (peer.ts), at an address nobody can guess: a page in a
//   browser on this machine is in the cgroup too;
// - a tool call is sent once: a call cut off is answered as an unknown
//   outcome, for the model to read, never sent again;
// - only a whole list the platform gave changes `last`: a failure, or a route
//   that is gone for a moment, takes no tool from a harness;
// - no trouble of the platform's reaches a harness outside a call: its first
//   handshake and lists wait FIRST_MS at most, together, then get the last list,
//   or an empty one. A turn waits TURN_MS at
//   most, or FIRST_MS while there is no list yet; what comes later is found
//   before the next.

import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { log } from '../log.js';
import { apiUrl, type CloudKey, keptFetch, V1_PREFIX } from './cloud.js';
import { admits } from './peer.js';

/** The server's name in both harnesses: a tool is `mcp__connectors__<alias>`. No hyphen: Codex would turn it into an underscore. */
export const CONNECTORS = 'connectors';
/** The platform's MCP route, below `V1_PREFIX`. */
const ROUTE = '/mcp';
/** The MCP request headers passed on; every other is the harness's own. */
const FORWARDED = ['content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name'];
const VERSION = '2026-07-28';
/** The protocols before it that the platform's route speaks, which start with `initialize`. */
const OLDER = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_BODY = 16 * 1024 * 1024;
/** How long the platform may take to list; nobody waits that long. */
const LISTING_MS = 10_000;
const FIRST_MS = 1000;
const TURN_MS = 400;
/** A list this recent is not asked for again when a harness lists: its start asked, or the check before the turn did. */
const FRESH_MS = 2000;
/** How long a platform that never had the route is not asked again: twice as long each time, up to the second. */
const ABSENT_MS = 5000;
const ABSENT_MAX_MS = 10 * 60_000;
/** A call may go on for minutes, but not in silence: the platform streams, from the start and with a beat every 15 s. */
const SILENT_MS = 45_000;
/** Where the platform's list carries the text for `instructions`, and how long one may be: a longer one is left out, not cut. */
const TEXT = 'dev.opencomputer/instructions';
const MAX_TEXT = 2000;
const MAX_PAGES = 50;
const MAX_TRIES = 3;

/** Each tool's name, and a digest of what the model is told of it. */
type Tools = Map<string, string>;
/** What a harness holds against the platform's list now. `added`: only new tools; `changed`: one was replaced or is gone. */
export type Drift = 'none' | 'added' | 'changed';

/** One harness's address at the endpoint. */
export interface ConnectorsLink {
  readonly url: string;
  drift(): Promise<Drift>;
  /** The harness is about to list again: the next list is what it holds. */
  relist(): void;
}

export interface Connectors {
  link(): ConnectorsLink;
  close(): void;
}

export interface ConnectorsOptions {
  /** The session's key (cloud.ts `heldKey`); undefined while there is no session. */
  key: (refused?: string) => Promise<CloudKey> | undefined;
  /** False only where runners have no cgroup of their own. */
  peerCheck: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  silentMs?: number;
}

interface Message {
  id?: string | number;
  method?: string;
  params?: any;
}

interface Listing {
  tools: unknown[];
  digests: Tools;
  /** For the model, of the services these tools are of. Not in the digests: new words alone replace no harness. */
  text?: string;
  at: number;
}
const NOTHING: Listing = { tools: [], digests: new Map(), at: 0 };

/** One harness's side: what it holds once it has listed, and until when it may wait for a first list. */
interface Held {
  held?: Tools;
  by?: number;
}

export async function serveConnectors(o: ConnectorsOptions): Promise<Connectors> {
  const now = o.now ?? Date.now;
  const doFetch = o.fetch ?? keptFetch();
  /** By address. */
  const links = new Map<string, Held>();
  let last: Listing | undefined;
  let listing: Promise<void> | undefined;
  let absent = { until: 0, wait: ABSENT_MS };
  /**
   * The list harnesses were last found behind of, and how often in a row: one that never catches up is left as it is.
   * Of all links together: a Codex that is behind is replaced, and the next one has a link of its own.
   */
  let behind = { list: '', times: 0 };

  /** The platform's answer to `body`; undefined while there is no session. */
  const ask = async (body: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response | undefined> => {
    const k = await o.key();
    if (!k) return undefined;
    // No redirect is followed: one to another origin would take the key's header along.
    const send = (key: CloudKey) => doFetch(apiUrl(key, ROUTE, V1_PREFIX), { method: 'POST', headers: { ...headers, 'x-api-key': key.token }, body, signal, redirect: 'manual' });
    const res = await send(k);
    if (res.status !== 401) return res;
    await res.body?.cancel();
    const next = await o.key(k.token);
    return next && send(next);
  };

  /** Asks the platform for the whole list, into `last`; one asking at a time, which never fails. */
  const refresh = () =>
    (listing ??= list(AbortSignal.timeout(LISTING_MS))
      .catch((e) => log.warn('connectors: the tools were not listed:', (e as Error).message))
      .finally(() => (listing = undefined)));

  const list = async (signal: AbortSignal) => {
    if (now() < absent.until) return;
    const tools: unknown[] = [];
    let cursor: string | undefined;
    let text: string | undefined;
    for (let id = 1; id <= MAX_PAGES; id++) {
      const _meta = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'computer-runner', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
      const body = JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params: { ...(cursor && { cursor }), _meta } });
      // With an Idempotency-Key, cloud.ts sends again what met a connection already closed: never a tool call.
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': VERSION, 'mcp-method': 'tools/list', 'idempotency-key': randomUUID() };
      const res = await inTime(ask(body, headers, signal), signal); // the key may be the host's to mint
      if (!res) return;
      const answered = await res.text();
      if (res.status === 404 && !last && !/"jsonrpc"/.test(answered)) {
        absent = { until: now() + absent.wait, wait: Math.min(absent.wait * 2, ABSENT_MAX_MS) };
        return log.info('connectors: the platform has no MCP route; serving no tools');
      }
      const r = resultOf(answered, id);
      if (!res.ok || !Array.isArray(r?.tools)) throw new Error(`the platform answered ${res.status}${codeOf(answered)} without a list`);
      tools.push(...r.tools.filter((t: any) => typeof t?.name === 'string'));
      if (id === 1) text = textOf(r); // the same on every page
      cursor = r.nextCursor;
      if (!cursor) return void (last = { tools, digests: digests(tools), text, at: now() });
    }
    throw new Error(`more than ${MAX_PAGES} pages`);
  };

  /** What a harness that starts or lists is given. */
  const current = async (link: Held) => {
    link.by ??= now() + FIRST_MS;
    if (!last || now() - last.at > FRESH_MS) await within(refresh(), last ? TURN_MS : Math.max(0, link.by - now()));
    return last ?? NOTHING;
  };

  const serve = async (link: Held, req: http.IncomingMessage, res: http.ServerResponse) => {
    const body = await read(req);
    if (body === undefined) return end(res, 413);
    let m: Message;
    try {
      m = JSON.parse(body);
    } catch {
      return end(res, 400);
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return end(res, 400);
    if (m.id === undefined) return end(res, 202); // a notification: the platform keeps no state one could change
    if (m.method === 'tools/call') return call(m, body, req, res);
    const modern = req.headers['mcp-protocol-version'] === VERSION;
    if (m.method !== 'tools/list') {
      const text = m.method === (modern ? 'server/discover' : 'initialize') ? (await current(link)).text : undefined;
      return answer(res, m, handshake(m, modern, text), modern);
    }
    const { tools, digests } = await current(link);
    if (!last && listing) log.warn('connectors: a harness listed before the platform had answered; it starts without the tools');
    link.held ??= digests;
    answer(res, m, { result: { tools, ...(modern && COMPLETE) } });
  };

  const call = async (m: Message, body: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const silent = new AbortController();
    const silence = setTimeout(() => silent.abort(new Error('silence')), o.silentMs ?? SILENT_MS);
    const signal = AbortSignal.any([gone.signal, silent.signal]);
    const say = (message: string) => answer(res, m, { error: { code: -32000, message } });
    try {
      const headers: Record<string, string> = {};
      for (const h of FORWARDED) if (typeof req.headers[h] === 'string') headers[h] = req.headers[h] as string;
      const up = await inTime(ask(body, headers, signal), signal);
      if (!up) return say('There is no session to call this tool for.');
      const type = { 'content-type': up.headers.get('content-type') ?? 'application/json' };
      if (!up.ok) {
        const text = await up.text();
        // Never the bare status: a harness reads its own meaning into one (Claude Code takes 403 for a sign-in to offer).
        if (/"jsonrpc"/.test(text)) return void res.writeHead(up.status, type).end(text);
        return say(up.status < 500 ? `The connectors service refused the call (${up.status}); it was not carried out.` : `The connectors service failed (${up.status}). ${UNKNOWN}`);
      }
      res.setHeader('content-type', type['content-type']);
      res.writeHead(up.status);
      res.flushHeaders(); // a long call's headers come before its answer
      if (up.body) for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
        silence.refresh();
        if (!res.write(chunk)) await drained(res);
      }
      res.end();
    } catch (e) {
      if (gone.signal.aborted) return;
      log.warn('connectors: a call was not answered:', (e as Error).message);
      const message = `${silent.signal.aborted ? 'The connectors service stopped answering.' : 'The connection was lost before an answer.'} ${UNKNOWN}`;
      if (!res.headersSent) return say(message);
      if (!/event-stream/.test(String(res.getHeader('content-type')))) return void res.destroy(); // cut in the middle of an answer
      res.end(`\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message } })}\n\n`);
    } finally {
      clearTimeout(silence);
    }
  };

  const server = http.createServer((req, res) => {
    const link = links.get((req.url ?? '').slice(1));
    if (!link) return end(res, 404);
    // No stream of the server's own (GET): a changed list is found before each turn. No session to end (DELETE).
    if (req.method !== 'POST') return end(res, 405);
    serve(link, req, res).catch((e) => (log.warn('connectors:', e?.message ?? e), res.destroy()));
  });
  // Synchronous, so before a byte of the connection is read.
  server.on('connection', (c) => void (admits(c, port, { name: 'connectors', peerCheck: o.peerCheck }) || c.destroy()));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => (server.off('error', reject), resolve()));
  });
  server.on('error', (e) => log.warn('connectors:', e.message));
  server.unref();
  const { port } = server.address() as AddressInfo;

  return {
    link() {
      const id = randomUUID();
      const link: Held = {};
      links.set(id, link);
      void current({}); // on its way before the harness asks
      return {
        url: `http://127.0.0.1:${port}/${id}`,
        relist: () => void (link.held = undefined),
        async drift() {
          // A spare listed before it had a session, so holds nothing: each turn waits for the first list as a cold start does, until there is one.
          await within(refresh(), last ? TURN_MS : FIRST_MS);
          // A harness that has not listed yet will be given the list as it is then, or, where a repository turned the server off, never asks.
          const d = link.held && last ? compare(link.held, last.digests) : 'none';
          if (d === 'none') return (behind = { list: '', times: 0 }), d;
          const list = JSON.stringify([...last!.digests].sort());
          behind = { list, times: behind.list === list ? behind.times + 1 : 1 };
          if (behind.times <= MAX_TRIES) return d;
          log.warn(`connectors: the harness still does not hold the current tools after ${MAX_TRIES} tries; going on with what it has`);
          return 'none';
        },
      };
    },
    close: () => (server.close(), server.closeAllConnections()),
  };
}

export function compare(held: Tools, current: Tools): Drift {
  for (const [name, d] of held) if (current.get(name) !== d) return 'changed';
  return current.size > held.size ? 'added' : 'none';
}

const digests = (tools: any[]): Tools =>
  new Map(tools.map((t) => [t.name, createHash('sha256').update(stable({ d: t.description, i: t.inputSchema, a: t.annotations })).digest('base64')]));

/** JSON with its keys in order: the same definition reads the same however it was written. */
const stable = (v: unknown) =>
  JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

/** The result for request `id` in an answer, which is JSON or an event stream. */
export function resultOf(text: string, id: unknown): any {
  const of = (json: string) => {
    try {
      const m = JSON.parse(json);
      return m?.id === id ? m.result : undefined;
    } catch {
      return undefined;
    }
  };
  if (text.trimStart().startsWith('{')) return of(text);
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    const r = data && of(data);
    if (r) return r;
  }
  return undefined;
}

/** What the platform calls its refusals of this route; the numbers are JSON-RPC's. */
const CODES = new Set([
  'unauthorized', 'forbidden', 'origin_forbidden', 'computer_key_forbidden', 'session_key_required', 'session_mismatch', 'session_ended', 'published_bot', 'internal_error',
  '-32700', '-32600', '-32601', '-32602', '-32603', '-32020', '-32022',
]);

/** The platform's own word for a refusal, for the log: of an answer that is no list, only a code known here is kept. */
function codeOf(text: string): string {
  try {
    const e = JSON.parse(text)?.error;
    const code = String(e?.data?.code ?? e?.code ?? '');
    return CODES.has(code) ? ` (${code})` : '';
  } catch {
    return '';
  }
}

const UNKNOWN = 'Whether the call took effect is not known: check before calling again.';
const INFO = { name: CONNECTORS, version: '1' };
/** What an answer of 2026-07-28 also says: whole, and how long it may be kept. */
const COMPLETE = { resultType: 'complete', ttlMs: 60_000, cacheScope: 'private' };

const textOf = (r: any): string | undefined => {
  const t = r._meta?.[TEXT];
  return typeof t === 'string' && t && t.length <= MAX_TEXT ? t : undefined;
};

/** The answer to anything but a list or a call; `instructions` undefined is left out. */
function handshake(m: Message, modern: boolean, instructions?: string) {
  if (modern && m.method === 'server/discover')
    return { result: { supportedVersions: [VERSION], capabilities: { tools: {} }, instructions, ...COMPLETE, _meta: { 'io.modelcontextprotocol/serverInfo': INFO } } };
  const asked = m.params?.protocolVersion;
  if (!modern && m.method === 'initialize') return { result: { protocolVersion: OLDER.includes(asked) ? asked : OLDER[0], capabilities: { tools: {} }, serverInfo: INFO, instructions } };
  if (!modern && m.method === 'ping') return { result: {} };
  return { error: { code: -32601, message: 'This server only lists and calls tools' } };
}

const end = (res: http.ServerResponse, status: number) => void res.writeHead(status).end();
/** In 2026-07-28 an unknown method is also a 404. */
const answer = (res: http.ServerResponse, m: Message, a: object, modern = false) =>
  void res.writeHead(modern && 'error' in a ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...a }));

/** A request's body; undefined past MAX_BODY. */
async function read(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > MAX_BODY) return undefined;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const drained = (res: http.ServerResponse) =>
  new Promise<void>((resolve) => {
    const done = () => (res.off('drain', done), res.off('close', done), resolve());
    res.on('drain', done).on('close', done);
  });

const inTime = <T>(p: Promise<T>, signal: AbortSignal) =>
  Promise.race([p, new Promise<never>((_, no) => signal.addEventListener('abort', () => no(new Error('no answer in time')), { once: true }))]);

/** `p`, or `ms` if that is sooner. */
const within = (p: Promise<void>, ms: number) => {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<void>((resolve) => (t = setTimeout(resolve, ms)))]).finally(() => clearTimeout(t));
};
