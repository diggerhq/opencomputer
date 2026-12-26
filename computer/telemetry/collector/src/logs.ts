// Host logs to Axiom (work 163): Vector on a Computer host posts
// NDJSON here with the host's telemetry credential, and the collector forwards
// it to Axiom with a token no host holds (work 072: no Axiom credential on a
// computer, where sessions run).
//
// Records are flat JSON objects. The collector overwrites `org_id` and
// `host_id` from the credential, caps every string, and redacts secret-shaped
// text in every string field. Vector on the host chooses what is read (units,
// fields); this file is the last check before Axiom, and it is the one place
// redaction rules live, so a new rule ships without touching any host.
//
// Invariants: never throws; a record that is not an object is dropped and
// counted; a forward is all-or-nothing (non-2xx is a failure, the handler
// answers 503 and Vector retries from its disk buffer).

import type { Credential } from './credential.js';

export const MAX_RECORDS = 5_000;
export const MAX_STRING = 8_192;
export const MAX_KEYS = 64;
const TIMEOUT_MS = 10_000;

export type LogRecord = Record<string, unknown>;

export interface Stamped {
  logs: LogRecord[];
  invalid: number;
}

const isPlain = (v: unknown): v is LogRecord => typeof v === 'object' && v !== null && !Array.isArray(v);

/** NDJSON (Vector's framing) or a JSON array; a string is the 400 reason. */
export function parseRecords(text: string): unknown[] | string {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const all = JSON.parse(trimmed);
      return Array.isArray(all) && all.length <= MAX_RECORDS ? all : 'too many records';
    } catch {
      return 'not JSON';
    }
  }
  const lines = trimmed.split('\n').filter((l) => l.trim());
  if (lines.length > MAX_RECORDS) return 'too many records';
  const out: unknown[] = [];
  for (const l of lines) {
    try {
      out.push(JSON.parse(l));
    } catch {
      out.push(undefined); // counted as invalid, the rest goes through
    }
  }
  return out;
}

// Secret-shaped text, replaced wherever it appears in a string field. Ordered:
// the specific token shapes first, then `key=value` pairs whose key names a secret.
const REDACT: [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, '[redacted]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[redacted]'],
  [/\bv1\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]'],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1[redacted]@'],
  [/\b([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|credential|private[_-]?key|auth)[A-Za-z0-9_.-]*)(\s*[=:]\s*|"\s*:\s*")("?)[^\s"',;&]+/gi, '$1$2$3[redacted]'],
];

export function redact(s: string): string {
  let out = s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…[truncated]` : s;
  for (const [re, to] of REDACT) out = out.replace(re, to);
  return out;
}

function clean(v: unknown, depth: number): unknown {
  if (typeof v === 'string') return redact(v);
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v;
  if (depth >= 2) return undefined;
  if (Array.isArray(v)) return v.slice(0, MAX_KEYS).map((x) => clean(x, depth + 1));
  if (isPlain(v)) {
    const out: LogRecord = {};
    for (const [k, x] of Object.entries(v).slice(0, MAX_KEYS)) {
      const c = clean(x, depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

/** Stamp identity and clean. `org_id`/`host_id` always come from the credential. */
export function stamp(records: unknown[], who: Credential, collectorVersion: string): Stamped {
  const out: Stamped = { logs: [], invalid: 0 };
  for (const r of records) {
    if (!isPlain(r)) {
      out.invalid++;
      continue;
    }
    const c = clean(r, 0) as LogRecord;
    c.org_id = who.org_id;
    c.host_id = who.host_id;
    c.collector_version = collectorVersion;
    out.logs.push(c);
  }
  return out;
}

export interface AxiomTarget {
  url: string;
  token: string;
  fetch: typeof fetch;
}

/** True when Axiom accepted every record (or there were none). */
export async function ingest(t: AxiomTarget, dataset: string, records: LogRecord[]): Promise<boolean> {
  if (!records.length) return true;
  // Called unbound: Workers' fetch throws "Illegal invocation" as a method of `t`.
  const f = t.fetch;
  try {
    const res = await f(`${t.url.replace(/\/+$/, '')}/v1/datasets/${encodeURIComponent(dataset)}/ingest?timestamp-field=timestamp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${t.token}`, 'Content-Type': 'application/x-ndjson' },
      body: `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}
