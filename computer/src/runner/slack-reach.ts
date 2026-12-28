// Stops writing to a Slack thread that can no longer take anything (work 216).
//
// A deleted or archived channel, a bot taken out of it, or a revoked token
// refuses every call, and nothing the runner does can change that. Before
// this, each turn of such a session kept trying: the message writer re-posts
// a refused message every 1.2 s for as long as the message is open, so one
// session whose channel was deleted made 3,379 failed calls over 3 days, all
// while its turns ran and its answers reached the app.
//
// Here the session's Slack client counts those refusals. After `GONE_AFTER`
// in a row for the session's own channel (or for the token, which is all of
// it), every later call to that channel (or, for the token, every call) is
// refused here, with the same error Slack gave, and never sent: the code that handles a refused call runs as it does today, and
// the session goes on working; only its Slack copy stops. The latch is
// reported once, with its cause.
//
// It heals the ways the thread can: a message from that thread (it is alive
// again), and a new token (main.ts makes a new client, with a new latch).
// Errors that can heal on their own (rate limits, Slack's own failures,
// refused arguments) neither count nor latch.

/** Refusals of the channel: they hold until someone changes it in Slack. Not thread_not_found: Slack also gives it for one missing thread a link names, and the latch closes the whole channel. */
const CHANNEL_GONE = new Set(['channel_not_found', 'is_archived', 'not_in_channel']);
/** Refusals of the token: they hold for every call until a new token arrives. */
const TOKEN_GONE = new Set(['account_inactive', 'token_revoked', 'invalid_auth']);
/** Refusals in a row, with no success between, before the latch. */
export const GONE_AFTER = 3;

export interface Gone {
  /** The Slack error code that latched it. */
  code: string;
  /** The method of the call that latched it. */
  method: string;
  /** The refusals counted. */
  calls: number;
}

export interface Reach<T> {
  client: T;
  /** Why the thread is unreachable, once latched. */
  gone(): Gone | undefined;
  /** The thread was heard from: write to it again. */
  heard(): void;
}

const codeOf = (e: unknown): string | undefined => {
  const c = (e as { data?: { error?: unknown } } | undefined)?.data?.error;
  return typeof c === 'string' ? c : undefined;
};

const channelOf = (a: unknown): string | undefined => {
  if (!a || typeof a !== 'object') return undefined;
  const o = a as { channel?: unknown; channel_id?: unknown };
  const c = o.channel ?? o.channel_id;
  return typeof c === 'string' ? c : undefined;
};

/** A Slack error as the WebClient throws it, so callers see what they would have from Slack. */
const refusal = (g: Gone) =>
  Object.assign(new Error(`An API error occurred: ${g.code}`), { code: 'slack_webapi_platform_error', data: { ok: false, error: g.code } });

/**
 * Wrap the session's Slack client. `channel` is the session's own: a channel
 * code counts, and once latched refuses, only calls that name it, so names
 * and other channels (a link the agent reads) still go out; only a success
 * there resets its count. A token code counts on any call and, latched,
 * refuses all; any success resets it. `onGone` is called once per latch.
 */
export function reaching<T extends object>(client: T, channel: string | undefined, onGone: (g: Gone) => void): Reach<T> {
  const misses = { channel: 0, token: 0 };
  const gone: { channel?: Gone; token?: Gone } = {};
  const own = (args: unknown) => channel !== undefined && channelOf(args) === channel;
  const latch = (kind: 'channel' | 'token', g: Gone) => {
    gone[kind] = g;
    try {
      onGone(g);
    } catch {
      // Reporting never fails a call.
    }
  };
  const settle = (method: string, args: unknown, e?: unknown) => {
    const mine = own(args);
    if (!e) {
      misses.token = 0;
      if (mine) misses.channel = 0;
      return;
    }
    const code = codeOf(e);
    const kind = code && TOKEN_GONE.has(code) ? 'token' : code && CHANNEL_GONE.has(code) && mine ? 'channel' : undefined;
    if (!code || !kind || gone[kind]) return;
    if (++misses[kind] >= GONE_AFTER) latch(kind, { code, method, calls: misses[kind] });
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
        const g = gone.token ?? (own(args[0]) ? gone.channel : undefined);
        if (g) return Promise.reject(refusal(g));
        let r: unknown;
        try {
          r = Reflect.apply(f, owner, args);
        } catch (e) {
          settle(name, args[0], e);
          throw e;
        }
        if (!(r instanceof Promise)) return r;
        return r.then(
          (v) => (settle(name, args[0]), v),
          (e) => {
            settle(name, args[0], e);
            throw e;
          },
        );
      },
    });
  return {
    client: wrap(client, '') as T,
    gone: () => gone.token ?? gone.channel,
    heard() {
      misses.channel = misses.token = 0;
      gone.channel = gone.token = undefined;
    },
  };
}
