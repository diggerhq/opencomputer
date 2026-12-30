// The request as the session journal identifies it, shared by the gateway and writer.
// A delivery can cross a runner upgrade in either direction. Compute this before the
// gateway replaces a Slack turn with model text, which no longer has its timestamp.
import { createHash } from 'node:crypto';

/** JSON with sorted keys, so equal params hash equally. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function requestHash(method: string, params: Record<string, unknown>, slack?: unknown): string {
  const { idempotencyKey: _, ...rest } = params;
  if (method === 'turns.send') rest.ifBusy ??= 'queue';
  return createHash('sha256').update(stable(slack ? { ...rest, slack } : rest)).digest('hex');
}
