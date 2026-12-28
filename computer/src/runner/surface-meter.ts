// Times every frontend API call of a runner (work 054, K8 and the
// visible-output milestones). The runner's one Slack client (convention 6) is
// wrapped once, so every call — from Session, Segment, prompts, panels — is
// observed without touching the call sites.
//
// Two facts come from the caller: a write whose arguments are in
// `placeholderWrites` shows only the turn's opening `Started` card (work 068),
// so telemetry can tell first visible apart from first content; and a write
// whose arguments are in `queuedSince` carries content that has waited since
// then (segment.ts), so `queued_ms` plus the call's own duration is how stale
// the content was when the person could see it (work 082, `client.lag`).
// `textQueuedSince` is the same for the model's text alone: Slack's text lag
// beside the app's (design 022, 8.2; web/src/surface/store/hot-path.ts). It
// starts when the model's delta reached the session, before the session's
// hold-back and text filter (session.ts carries that moment into the segment),
// as the app's lag starts at the delta's `at`.
//
// `textSources` says where that text came from (text-source.ts), and every call
// says when it was made, both as raw times (design 029, 0c): what a hop took is
// a query, never computed here. A failed call carries them too, so what a
// refusal or a rate limit cost can be counted apart.
//
// Invariants: the wrapper never changes arguments, results or errors, and an
// observer that throws is ignored. Only the method name, duration, outcome,
// rate-limit facts, the placeholder mark, times and the text's positions leave; never
// arguments or responses.

import type { TextSource } from './text-source.js';

/** Calls that change what a person sees in the thread. */
export const VISIBLE_METHODS = new Set([
  'chat.postMessage',
  'chat.update',
  'chat.startStream',
  'chat.appendStream',
  'chat.stopStream',
  'files.uploadV2',
  'files.completeUploadExternal',
]);

/** Arguments of writes that show only a turn's opening card (segment.ts); never sent anywhere. */
export const placeholderWrites = new WeakSet<object>();

/** Arguments of writes carrying content, and when (`performance.now()`) the oldest of it was queued; never sent anywhere. */
export const queuedSince = new WeakMap<object, number>();

/** The same for the model text such a write carries, when it carries any (design 022, 8.2); never sent anywhere. */
export const textQueuedSince = new WeakMap<object, number>();

/** Where that text came from; never sent anywhere. */
export const textSources = new WeakMap<object, TextSource>();

export interface SurfaceCall {
  method: string;
  /** When the call was made, epoch ms. */
  requestedAt: number;
  ms: number;
  ok: boolean;
  /** The frontend's error code (`ratelimited`, `channel_not_found`, …), never a message. */
  error?: string;
  rateLimited?: boolean;
  retryAfterS?: number;
  /** The write showed only the turn's opening card, not content. */
  placeholder?: boolean;
  /** How long the oldest content in this write waited before the call was made, ms. */
  queuedMs?: number;
  /** The same for the oldest model text in it, when it carries any: Slack's text lag is this plus `ms`. */
  textQueuedMs?: number;
  /** Where that text came from. */
  source?: TextSource;
}

/**
 * Errors that mean the frontend is already in the state the call asked for
 * (removing a 👀 the gateway never added: it acknowledges with a status where
 * it can). They count as successful calls, not as frontend errors in K8.
 */
const SETTLED = new Set(['no_reaction', 'already_reacted']);

interface SlackError {
  data?: { error?: unknown };
  code?: unknown;
  retryAfter?: number;
}

const errorCode = (err: unknown): string => {
  const e = err as SlackError | undefined;
  const c = e?.data?.error ?? e?.code ?? 'unknown';
  return typeof c === 'string'
    ? c
        .replace(/[^a-z0-9_.]/gi, '_')
        .toLowerCase()
        .slice(0, 64)
    : 'unknown';
};

/** Wrap a Slack client (or any `ns.method()` client): each call reports to `observe`. */
export function meteredClient<T extends object>(client: T, observe: (c: SurfaceCall) => void, now = () => performance.now()): T {
  const report = (c: SurfaceCall) => {
    try {
      observe(c);
    } catch {
      // Telemetry never fails a Slack call.
    }
  };
  // biome-ignore lint/suspicious/noExplicitAny: wraps any client namespace or method, untyped by nature
  const wrap = (target: any, name: string, owner?: unknown): any =>
    new Proxy(target, {
      get(t, prop) {
        const v = Reflect.get(t, prop, t);
        if (typeof prop !== 'string' || prop === 'then' || prop === 'constructor') return v;
        if (typeof v === 'function' || (v && typeof v === 'object' && !Array.isArray(v) && /^[a-z]/.test(prop)))
          return wrap(v, name ? `${name}.${prop}` : prop, t);
        return v;
      },
      apply(f, _this, args) {
        const started = now();
        const requestedAt = Date.now();
        const a = args[0] && typeof args[0] === 'object' ? (args[0] as object) : undefined;
        const since = a && queuedSince.get(a);
        const textSince = a && textQueuedSince.get(a);
        const source = a && textSources.get(a);
        const call = { method: name, requestedAt, ...(source ? { source } : {}) };
        const mark = {
          ...(a && placeholderWrites.has(a) ? { placeholder: true } : {}),
          ...(since !== undefined ? { queuedMs: Math.max(0, Math.round(started - since)) } : {}),
          ...(textSince !== undefined ? { textQueuedMs: Math.max(0, Math.round(started - textSince)) } : {}),
        };
        let r: unknown;
        try {
          r = Reflect.apply(f, owner, args);
        } catch (e) {
          report({ ...call, ms: now() - started, ok: false, error: errorCode(e) });
          throw e;
        }
        if (!(r instanceof Promise)) return r;
        return r.then(
          (v) => (report({ ...call, ms: now() - started, ok: true, ...mark }), v),
          (e: SlackError | undefined) => {
            const code = errorCode(e);
            const limited = code === 'slack_webapi_rate_limited_error' || e?.data?.error === 'ratelimited';
            if (SETTLED.has(code)) report({ ...call, ms: now() - started, ok: true });
            else report({ ...call, ms: now() - started, ok: false, error: code, rateLimited: limited, retryAfterS: e?.retryAfter });
            throw e;
          },
        );
      },
    });
  return wrap(client, '');
}
