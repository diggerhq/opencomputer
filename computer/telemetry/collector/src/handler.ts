// The telemetry collector's request handler (work 054, "Independence from the product"):
// hosts POST batches here with a backend-signed credential; the collector
// verifies it offline, rate-limits per host, stamps identity, re-validates,
// digests repository names and forwards to Tinybird. `/v1/logs` (work 163,
// logs.ts) takes host logs on the same credential and forwards
// them to Axiom.
//
// Invariants: stateless; no storage, Durable Objects, service bindings or
// calls to anything we run (the rate-limit binding is the only binding), and
// nothing imported from the backend, so a product outage cannot stop collection.
// Status codes are the host's contract: 2xx delete the batch, 401/400/413
// drop it (`rejected`), 429 and 5xx keep it and retry with backoff.

import { parseDenylist, verify } from './credential.js';
import { digestKey, parseBatch, processBatch } from './batch.js';
import { forward } from './tinybird.js';
import { ingest, parseRecords, stamp } from './logs.js';

interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  /** Tinybird regional API base, e.g. `https://api.us-west-2.aws.tinybird.co`. */
  TINYBIRD_API_URL?: string;
  /** `calvin_append_collector`. Unset: accept and discard (telemetry off). */
  TINYBIRD_APPEND_TOKEN?: string;
  /** Secret for repository-name digests. */
  REPO_DIGEST_KEY?: string;
  /** The backend's Ed25519 public key(s), raw base64url, comma-separated during rotation. */
  CREDENTIAL_PUBLIC_KEY?: string;
  /** Revoked host ids and `org:<org_id>` entries, comma-separated. */
  CREDENTIAL_DENYLIST?: string;
  /** Axiom ingest token for host logs (work 163). Unset: `/v1/logs` accepts and discards. */
  AXIOM_INGEST_TOKEN?: string;
  /** Axiom API base; default `https://api.axiom.co`. */
  AXIOM_URL?: string;
  /** Dataset for host logs, e.g. `oc-platform-logs-prod`. */
  AXIOM_LOGS_DATASET?: string;
  /** Set at deploy (`--var VERSION:<sha>`). */
  VERSION?: string;
  RATE_LIMITER?: RateLimit;
}

export const MAX_BODY_BYTES = 1 << 20;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export async function handle(req: Request, env: Env, fetcher: typeof fetch = fetch, now = Date.now()): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === '/healthz') return json(200, { ok: true });
  if (url.pathname !== '/v1/events' && url.pathname !== '/v1/logs') return json(404, { error: 'not found' });
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  const logs = url.pathname === '/v1/logs';

  // Off: accept and discard, so hosts never build up a spool against it.
  const tb = { url: env.TINYBIRD_API_URL, token: env.TINYBIRD_APPEND_TOKEN, digest: env.REPO_DIGEST_KEY };
  const ax = { token: env.AXIOM_INGEST_TOKEN, dataset: env.AXIOM_LOGS_DATASET };
  if (!(logs ? ax.token : tb.token)) return json(202, { discarded: true });
  if (!env.CREDENTIAL_PUBLIC_KEY || (logs ? !ax.dataset : !tb.url || !tb.digest)) return json(503, { error: 'collector not configured' });

  const auth = req.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const who = await verify(token, env.CREDENTIAL_PUBLIC_KEY, Math.floor(now / 1000), parseDenylist(env.CREDENTIAL_DENYLIST));
  if (!who) return json(401, { error: 'invalid credential' });

  // Logs have their own budget, so a burst of them never delays telemetry.
  if (env.RATE_LIMITER && !(await env.RATE_LIMITER.limit({ key: logs ? `logs:${who.host_id}` : who.host_id })).success)
    return json(429, { error: 'rate limited' }, { 'Retry-After': '10' });

  const declared = Number(req.headers.get('Content-Length') ?? 0);
  if (declared > MAX_BODY_BYTES) return json(413, { error: 'too large' });
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return json(413, { error: 'too large' });
  if (logs) {
    const records = parseRecords(text);
    if (typeof records === 'string') return json(400, { error: records });
    const out = stamp(records, who, env.VERSION || 'dev');
    const target = { url: env.AXIOM_URL || 'https://api.axiom.co', token: ax.token ?? '', fetch: fetcher };
    if (!(await ingest(target, ax.dataset ?? '', out.logs))) return json(503, { error: 'storage unavailable' });
    return json(200, { logs: out.logs.length, invalid: out.invalid });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: 'not JSON' });
  }
  const batch = parseBatch(body);
  if (typeof batch === 'string') return json(400, { error: batch });

  const cf = (req as unknown as { cf?: { colo?: string } }).cf;
  const out = await processBatch(batch, who, await digestKey(tb.digest ?? ''), {
    version: env.VERSION || 'dev',
    region: cf?.colo ?? 'unknown',
    now,
  });
  const ok = await forward({ url: tb.url ?? '', token: tb.token ?? '', fetch: fetcher }, out.events, out.turns);
  if (!ok) return json(503, { error: 'storage unavailable' });
  return json(200, { events: out.events.length, turns: out.turns.length, invalid: out.invalid });
}
