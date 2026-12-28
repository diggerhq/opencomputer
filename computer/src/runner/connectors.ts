// The connectors' endpoint on this machine (design 032, section 4): one MCP
// server, the same for both harnesses, whose tools are those of every
// connection granted to the session. It adds the session's key and forwards
// to the platform, which holds the credentials, checks the grant at every
// call and speaks to the remote servers. A new grant changes this server's
// list, never a harness's configuration.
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
// - `drift` never fails and never holds a turn longer than CHECK_MS, or
//   LISTING_MS where tools are granted and the harness is still starting: the
//   platform checks each call whatever the harness holds;
// - where the platform has no such route, or the session is not known yet (a
//   spare), it is an empty server, so a harness starts the same with it.

import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { log } from '../log.js';
import { apiUrl, type CloudKey, keptFetch } from './cloud.js';
import { admits } from './peer.js';

/** The server's name in both harnesses: a tool is `mcp__connectors__<alias>`. No hyphen: Codex would turn it into an underscore. */
export const CONNECTORS = 'connectors';
/** The platform's MCP route: not of the public API but of the edge's general mount, which reads a key from `x-api-key` alone. */
const MOUNT = '/api/managed-agents/v1';
const ROUTE = '/mcp';
/** The MCP request headers passed on; every other is the harness's own. */
const FORWARDED = ['content-type', 'accept', 'mcp-protocol-version', 'mcp-session-id', 'mcp-method', 'mcp-name'];
const ANSWERED = ['content-type', 'mcp-session-id'];
const VERSION = '2026-07-28';
const MAX_BODY = 16 * 1024 * 1024;
const CHECK_MS = 1500;
const LISTING_MS = 3000;
/** How long a platform without the route is not asked again. */
const ABSENT_MS = 10 * 60_000;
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
}

interface Message {
  id?: string | number;
  method?: string;
  params?: any;
}

class Link {
  /** What the harness holds, once it was answered a whole list, or refused one. */
  held?: Tools;
  private pages: Tools = new Map();
  private waiting: (() => void)[] = [];

  /** A page of the list was answered to the harness; `cursor`: the page it asked for. */
  page(r: { tools?: unknown; nextCursor?: string }, cursor?: string) {
    if (!cursor) this.pages = new Map();
    for (const [name, d] of digests(r.tools)) this.pages.set(name, d);
    if (!r.nextCursor) this.settle(this.pages);
  }

  /** It could not list: it holds nothing. */
  failed() {
    this.settle(new Map());
  }

  listed(ms: number): Promise<void> {
    if (this.held) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.waiting.push(() => (clearTimeout(t), resolve()));
    });
  }

  private settle(tools: Tools) {
    this.held ??= tools;
    for (const w of this.waiting.splice(0)) w();
  }
}

export async function serveConnectors(o: ConnectorsOptions): Promise<Connectors> {
  const now = o.now ?? Date.now;
  const doFetch = o.fetch ?? keptFetch();
  const links = new Map<string, Link>();
  let absentUntil = 0;
  /** The list harnesses were last found behind of, and how often in a row: one that never catches up is left as it is. */
  let behind = { list: '', times: 0 };

  /** The platform's answer to `body`; undefined where there is nobody to ask, or no such route. */
  const ask = async (body: string, headers: Record<string, string>, once: boolean, signal: AbortSignal): Promise<Response | undefined> => {
    if (now() < absentUntil) return undefined;
    const k = await o.key();
    if (!k) return undefined;
    const send = (key: CloudKey) =>
      doFetch(apiUrl(key, ROUTE, MOUNT), {
        method: 'POST',
        // With an Idempotency-Key, cloud.ts sends again what met a connection already closed: never a tool call.
        headers: { ...headers, ...(once ? {} : { 'idempotency-key': randomUUID() }), 'x-api-key': key.token },
        body,
        signal,
      });
    let res = await send(k);
    if (res.status === 401) {
      await res.body?.cancel();
      const next = await o.key(k.token);
      if (!next) return undefined;
      res = await send(next);
    }
    // With a session id, 404 is the protocol's word for a session that ended; with a JSON-RPC answer, for an unknown method.
    if (res.status !== 404 || headers['mcp-session-id']) return res;
    const text = await res.text();
    if (/"jsonrpc"/.test(text)) return new Response(text, { status: 404, headers: { 'content-type': 'application/json' } });
    log.info('connectors: the platform has no MCP route; serving no tools');
    absentUntil = now() + ABSENT_MS;
    return undefined;
  };

  /** The tools granted now; undefined when the platform did not say in time. */
  const inventory = async (): Promise<Tools | undefined> => {
    const signal = AbortSignal.timeout(CHECK_MS);
    const tools: Tools = new Map();
    let cursor: string | undefined;
    try {
      for (let i = 0; i < MAX_PAGES; i++) {
        const _meta = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'computer-runner', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
        const body = JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list', params: { ...(cursor && { cursor }), _meta } });
        const asked = ask(body, { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': VERSION, 'mcp-method': 'tools/list' }, false, signal);
        const res = await inTime(asked, signal); // the key may be the host's to mint
        if (!res) return tools;
        const r = resultOf(await res.text(), i + 1);
        if (!res.ok || !Array.isArray(r?.tools)) throw new Error(`the platform answered ${res.status} without a list`);
        for (const [name, d] of digests(r.tools)) tools.set(name, d);
        cursor = r.nextCursor;
        if (!cursor) return tools;
      }
      throw new Error(`more than ${MAX_PAGES} pages`);
    } catch (e) {
      return void log.warn('connectors: the tools were not checked:', (e as Error).message);
    }
  };

  const serve = async (link: Link, req: http.IncomingMessage, res: http.ServerResponse) => {
    const body = await read(req);
    if (body === undefined) return end(res, 413);
    let m: Message;
    try {
      m = JSON.parse(body);
    } catch {
      return end(res, 400);
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return end(res, 400);
    const listing = m.method === 'tools/list';
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      const headers: Record<string, string> = {};
      for (const h of FORWARDED) if (typeof req.headers[h] === 'string') headers[h] = req.headers[h] as string;
      const up = await ask(body, headers, m.method === 'tools/call', gone.signal);
      if (!up) {
        if (listing) link.page({ tools: [] });
        return answer(res, m, empty(m));
      }
      const out: Record<string, string> = {};
      for (const h of ANSWERED) if (up.headers.get(h)) out[h] = up.headers.get(h)!;
      if (listing) {
        const text = await up.text();
        const r = up.ok ? resultOf(text, m.id) : undefined;
        if (Array.isArray(r?.tools)) link.page(r, m.params?.cursor);
        else link.failed();
        return void res.writeHead(up.status, out).end(text);
      }
      if (!up.ok && m.method === 'initialize') link.failed();
      res.writeHead(up.status, out);
      res.flushHeaders(); // a long call's headers come before its answer
      if (up.body) for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) if (!res.write(chunk)) await drained(res);
      res.end();
    } catch (e) {
      if (gone.signal.aborted) return;
      log.warn(`connectors: ${m.method} was not answered:`, (e as Error).message);
      if (listing || m.method === 'initialize') link.failed();
      if (res.headersSent) return void res.destroy(); // cut in the middle of an answer
      const said = m.method === 'tools/call' ? 'The connection was lost before an answer. Whether the call took effect is not known: check before calling again.' : 'The connectors service did not answer.';
      answer(res, m, { error: { code: -32000, message: said } });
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
      const link = new Link();
      links.set(id, link);
      return {
        url: `http://127.0.0.1:${port}/${id}`,
        relist: () => void (link.held = undefined),
        async drift() {
          const current = await inventory();
          if (!current) return 'none';
          if (current.size) await link.listed(LISTING_MS);
          const d = link.held ? compare(link.held, current) : 'none';
          if (d === 'none') return (behind = { list: '', times: 0 }), d;
          const list = JSON.stringify([...current].sort());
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

function digests(tools: unknown): Tools {
  const out: Tools = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    if (typeof t?.name !== 'string') continue;
    const told = stable({ d: t.description, i: t.inputSchema, a: t.annotations });
    out.set(t.name, createHash('sha256').update(told).digest('base64'));
  }
  return out;
}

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

/** What a server with no tools answers. */
function empty(m: Message) {
  if (m.method === 'initialize') return { result: { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: CONNECTORS, version: '1' } } };
  if (m.method === 'tools/list') return { result: { tools: [] } };
  if (m.method === 'ping') return { result: {} };
  return { error: { code: -32601, message: 'Method not found' } };
}

const end = (res: http.ServerResponse, status: number) => void res.writeHead(status).end();
const answer = (res: http.ServerResponse, m: Message, a: object) =>
  m.id === undefined ? end(res, 202) : void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...a }));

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
