// The host's model access (work 097, design C3, C4 and C6): every session's
// runner reaches its model through the model proxy (computer/modelproxy), and
// this module binds each runner there to its session's route. A route is a
// profile the proxy loaded plus the values of its variables, or a refusal.
// The gateway sends routes; the proxy's control socket (model-proxy.ts) takes
// binds; a runner gets only the profile's `harness` object and where to
// connect (C4), never a variable. host/main.ts sees only this file.
//
// Invariants:
// - A runner's caller at the proxy is its runner id (`single` when runners are
//   not systemd units, `-identity=single`). One caller serves one session from
//   its bind to its release; a spare's session key is `spare/<id>`.
// - Sessions are kept by `cs_` id (session-index.ts). The proxy is told
//   `proxyName` (model-proxy.ts), still the key: what the wire release changes.
// - A caller the proxy holds under another name is released, then bound, on
//   the same connection: the proxy takes frames in order, holds a request that
//   falls between the two, and lets a stream in flight end on its credential.
//   For a runner this host did not launch (found after a restart) only a name
//   of its own session, or its own spare name, is released: outside a
//   container such a runner says itself whether it is a spare and which
//   session it serves, and one that says another's stays refused
//   (`caller_in_use`). The gateway's key for a session replaces the one a found
//   runner said, so a runner cannot keep its name and take another's id.
// - A session's route is the last one its own `deliver`, `start` or `model`
//   carried, else `models[harness]` from the last `welcome` or `credentials`,
//   else none, which is bound as a refusal. Nothing is persisted: a runner
//   found again after a host restart keeps the binding the proxy holds until
//   its session's route arrives with a delivery, a `model` frame or a call of
//   the session API (`called`, which settles it on `models` as a delivery
//   without a route does). One the proxy lists on `models[harness]`'s
//   credential, or not at all, is settled on `models` as soon as both are
//   known: when the proxy restarted with the host, its binding came back from
//   disk without the variables, and only a bind restores them (else every
//   model request of the session is held, then 503, until the runner exits).
// - A bind the proxy refuses is bound again as a refusal naming the code; a
//   refusal is never retried, so this cannot loop. A bind with no answer in
//   5 s drops the control connection, and the next hello re-sends every bind.
// - A route change on a live runner: an equal `harness[h]` rebinds in place and
//   pushes the runner its C4; any other rebinds and tells the runner to exit
//   after its turn. A new refusal only rebinds.
// - A runner learns why its session has no route it can run on: `model` is
//   `{ refused }` with the text its caller is bound to (C3's), sent when it
//   starts and again whenever a bind of its caller is answered.
// - Proxy down (no control connection with a hello): no `profiles` in the
//   gateway hello, `model-request` answers `proxy_unavailable`, no runner or
//   spare starts, live runners are left alone; 30 s down is logged as an error.
// - Variables never reach a log, a runner or telemetry.

import { existsSync } from 'node:fs';
import type net from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { MODEL_SOCKET } from '../protocol.js';
import type { GatewayToHost, HarnessName, HostCredentials, HostToGateway, HostToRunner, ModelProfile, ModelRoute, ModelRoutes } from '../protocol.js';
import { isEventName } from '../telemetry/catalog.js';
import type { Telemetry } from '../telemetry/emitter.js';
import { send } from '../ipc.js';
import { log } from '../log.js';
import { spareKind } from '../model-key.js';
import { type ModelProxy, modelProxy, type ProxyBind, type ProxyHello, type ProxyEvent, type ProxyOptions, proxyName } from './model-proxy.js';
import { type SessionNames, idOf, sessionIndex } from './session-index.js';
import { traceFields } from './trace.js';

export const NO_MODEL_CREDENTIAL = 'No model credential is configured for this computer.';
export const PROXY_DOWN = "This computer's model proxy is not running.";
export const SWITCHING = 'This thread is switching agents: it continues on the new one at your next message.';
export const noProfile = (name: string) => `This computer has no model profile \`${name}\`.`;
export const proxyRefused = (code: string) => `This computer's model proxy refused the session's credential (${code}).`;

const SPARE = 'spare/';
/** The proxy's events the host relays (computer/modelproxy/README.md); the catalog checks their data again. */
const RELAYED = new Set(['model.request', 'model.held', 'model.denied', 'model.binding', 'model.proxy_started', 'model.pool']);
const DOWN_ERROR_MS = 30_000;

/**
 * A proxy event as the host emits it, or undefined for one it does not relay. A spare has no session yet:
 * its key (`spare/<id>`) is no `session_key` (the boundary refuses a `/` there, and dropped the event as
 * `invalid`), so the event goes without one and says `spare` in its data.
 */
export function proxyEventFields(e: ProxyEvent): Record<string, unknown> | undefined {
  if (!RELAYED.has(e.name) || !isEventName(e.name)) return undefined;
  const spare = e.session_key?.startsWith(SPARE);
  const data = Object.fromEntries(Object.entries(e.data ?? {}).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)));
  const fields = Object.fromEntries(
    Object.entries({ session_key: spare ? undefined : e.session_key, duration_ms: e.duration_ms, outcome: e.outcome, error_type: e.error_type, provider: e.profile }).filter(
      ([, v]) => v !== undefined,
    ),
  );
  return { ...fields, data: spare ? { ...data, spare: true } : data };
}

export interface HostModelAccessDeps {
  /** The proxy's control socket, SP_MODEL_PROXY; unset: the proxy is down. */
  controlSocket?: string;
  /** Where runners reach the proxy's API, SP_MODEL_SOCKET; default MODEL_SOCKET. */
  modelSocket?: string;
  /** Runners are not systemd units: every runner is the proxy's caller `single`, and there are no spares. */
  single?: boolean;
  toGateway(m: HostToGateway): void;
  /** The session's runner, if it has one. */
  runner(s: SessionNames): { id: string; sock: net.Socket; harness?: HarnessName } | undefined;
  /** The organization's credentials, as the gateway last sent them. */
  creds(): HostCredentials | undefined;
  /** Tell the session's runner to exit after its turn: its route needs a new start. */
  exit(s: SessionNames): void;
  /** Whether runner `caller`'s unit still exists; a binding the proxy lists for one that does not is released. */
  unitExists(caller: string): Promise<boolean>;
  /** The profiles the host advertises changed: say hello to the gateway again. */
  rehello(): void;
  tm: Telemetry;
  /** The Codex CLI runners launch: a profile only for Codex is not advertised without it. */
  codexBin?: string;
  proxy?: ProxyOptions;
}

export type HostModelAccess = ReturnType<typeof hostModelAccess>;

/** Only `c`'s Slack fields, whatever else a gateway sent: no runner gets a model credential's value. */
export function slackOnly({ slackBotToken, slackBotUserId, teamId }: HostCredentials): HostCredentials {
  return { slackBotToken, slackBotUserId, ...(teamId !== undefined && { teamId }) };
}

/** What the host knows of a session's model. */
interface ModelSession extends SessionNames {
  /** Its own route; without one it runs on `models`. */
  route?: ModelRoute;
  /** Its runner, found after a host restart, while its route has not arrived yet. */
  found?: string;
  /** The credentials its runner was last delivered, for a C4 push. */
  last?: HostCredentials;
}

/** What the host has bound a caller to. */
interface Held {
  /** The runner's id: the caller, except under `single`. */
  id: string;
  /** Undefined: a spare. */
  session?: ModelSession;
  harness: HarnessName;
  /** This host did not launch the runner (found after a restart): what it is, a spare or a session's, may be only its own word. */
  found?: boolean;
  /** The proxy refused this caller's route: bound as a refusal with this text until the route changes or the proxy says hello. */
  refused?: string;
  /** The latest bind, true once bound to the session's route. */
  pending?: Promise<boolean>;
}

type Resolved = ({ profile: string; vars: Record<string, string>; key: string } | { mode: 'refuse'; reason: string }) & { switching?: true };

/** Its name at the proxy. */
const nameOf = (h: Held) => (h.session ? proxyName(h.session) : SPARE + h.id);
/**
 * Whether the proxy's `name` is `s`'s, whichever of its names a host bound it by: the one before the wire release (its key),
 * or that one, which a rollback leaves behind (its id). The key goes from here once the floor is 9 (W1b).
 */
const isNameOf = (name: string, s: SessionNames) => name === s.key || name === idOf(s);

export function hostModelAccess(o: HostModelAccessDeps) {
  const sessions = sessionIndex<ModelSession>();
  let models: ModelRoutes | undefined;
  /** By caller: what the host has bound there. */
  const held = new Map<string, Held>();
  /** By caller: the name the proxy holds it under, from its last hello and the frames sent since. */
  const named = new Map<string, string>();
  /** The runners and spares this host launched itself, by id: any other was found, and says itself what it is. */
  const launched = new Set<string>();
  let advertised = 'null';
  let downLogged = false;

  const callerOf = (id: string) => (o.single ? 'single' : id);
  /**
   * The session's entry, made when it is new. One found by its key takes the id `s` says: a thread's row can get a new one, and keeps its route.
   * One found by its id takes the key `s` says, unless `s` is a found runner's own word (`said`): its key may be one a found runner said.
   */
  function entry(s: SessionNames, said = false): ModelSession {
    const x = sessions.find(s) ?? { key: s.key };
    const id = idOf(s);
    const rekey = !said && x.key !== s.key;
    if (sessions.has(x) && (!id || id === idOf(x)) && !rekey) return x;
    sessions.remove(x);
    x.sessionId = id;
    if (rekey) x.key = s.key;
    sessions.add(x);
    return x;
  }
  /** `x` undefined: a spare, or a session the host has heard nothing of. */
  const routeOf = (x: ModelSession | undefined, h: HarnessName) => x?.route ?? models?.[h];
  const profileOf = (name: string): ModelProfile | undefined => proxy.hello?.profiles.find((p) => p.name === name);
  const harnessOf = (route: ModelRoute | undefined, h: HarnessName) => (route?.mode === 'profile' ? profileOf(route.profile)?.harness[h] : undefined);

  function resolve(x: ModelSession | undefined, h: HarnessName): Resolved {
    const route = routeOf(x, h);
    if (!route) return { mode: 'refuse', reason: NO_MODEL_CREDENTIAL };
    if (route.mode === 'refuse') return { mode: 'refuse', reason: route.reason };
    const p = profileOf(route.profile);
    if (!p) return { mode: 'refuse', reason: noProfile(route.profile) };
    if (p.harness[h] === undefined) return { mode: 'refuse', reason: SWITCHING, switching: true };
    return { profile: route.profile, vars: route.vars, key: route.key };
  }

  function release(caller: string) {
    named.delete(caller);
    proxy.release(caller);
  }

  /** `caller` is about to be bound as `h`: release it from another name first, unless only a found runner's word says it changed. */
  function rename(caller: string, h: Held) {
    const was = named.get(caller);
    const name = nameOf(h);
    if (was !== undefined && was !== name) {
      const own = was === SPARE + h.id || (!!h.session && isNameOf(was, h.session));
      if (h.found && !o.single && !own) return; // the proxy refuses the bind
      release(caller);
    }
    named.set(caller, name);
  }

  /** Send `caller`'s bind; resolves true once bound to its session's route. */
  function bind(caller: string): Promise<boolean> {
    const h = held.get(caller);
    if (!h) return Promise.resolve(false);
    const { switching: _, ...b } = h.refused ? ({ mode: 'refuse', reason: h.refused } as Resolved) : resolve(h.session, h.harness);
    rename(caller, h);
    const key = h.session?.key; // the gateway's name for what this bind is sent under: the entry's key can change before its answer
    const p = proxy.bind({ caller, sessionKey: nameOf(h), ...b } as ProxyBind).then((a): boolean | Promise<boolean> => {
      if (held.get(caller) !== h) return false;
      if (a.bound) {
        if (h.session) {
          o.toGateway({ t: 'model-bound', sessionKey: key!, ...('profile' in b ? { mode: 'profile', profile: b.profile, key: b.key } : { mode: 'refuse' }) });
          tell(h.session);
        }
        return 'profile' in b;
      }
      // Down or slow: the next hello re-sends it. A refusal refused: logged, never retried.
      if (a.code === 'proxy_unavailable' || a.code === 'timeout') return false;
      if (!('profile' in b)) return log.warn(`caller ${caller}: the model proxy refused to bind ${nameOf(h)} as refused (${a.code})`), false;
      log.warn(`session ${nameOf(h)}: the model proxy refused its credential (${a.code}); its requests are refused`);
      o.tm.emit('model.profile_refused', { ...(h.session ? traceFields(h.session) : { session_key: nameOf(h) }), provider: b.profile, outcome: 'failed', data: { caller, code: a.code } });
      h.refused = proxyRefused(a.code);
      return bind(caller).then(() => false);
    });
    h.pending = p;
    return p;
  }

  /** `h`'s runner serves its session, or is a spare, from now on. */
  function hold(h: Held) {
    if (h.session) h.session.found = undefined;
    const caller = callerOf(h.id);
    held.set(caller, h);
    return bind(caller);
  }

  /** `x`'s live runner, with its caller, when the host holds it for `x`. */
  function live(x: ModelSession) {
    const r = o.runner(x);
    const caller = r && callerOf(r.id);
    return caller && held.get(caller)?.session === x ? { r: r!, caller, h: held.get(caller)! } : undefined;
  }

  /** Settles once `x`'s latest bind was answered (or there is none). */
  const answered = async (x: ModelSession) => void (await live(x)?.h.pending);

  /** Push `x`'s live runner what it knows of its route now: C4, or why it has none. */
  function tell(x: ModelSession) {
    const l = live(x);
    const c = l && forRunner(x, x.last ?? o.creds(), l.h.harness);
    if (c) send(l.r.sock, { t: 'credentials', credentials: c } satisfies HostToRunner);
  }

  /** `x`'s route was `before`: rebind its live runner, and push it the new C4 or tell it to exit. */
  function changed(x: ModelSession, before: ModelRoute | undefined) {
    const l = live(x);
    if (!l) return;
    const after = routeOf(x, l.h.harness);
    if (isDeepStrictEqual(before, after)) return;
    l.h.refused = undefined;
    void bind(l.caller);
    if (!after || after.mode === 'refuse') return;
    const next = harnessOf(after, l.h.harness);
    if (next !== undefined && isDeepStrictEqual(harnessOf(before, l.h.harness), next)) tell(x);
    else o.exit(x);
  }

  /** Apply a route change to the sessions `xs`. */
  function update(xs: ModelSession[], apply: () => void) {
    const before = xs.map((x) => [x, routeOf(x, o.runner(x)?.harness ?? 'claude')] as const);
    apply();
    for (const [x, b] of before) changed(x, b);
  }

  /** `x`'s own route arrived (`route` may be absent: a delivery without one, which settles a found runner on `models`). */
  function routed(x: ModelSession, route: ModelRoute | undefined) {
    if (x.found !== undefined) {
      x.found = undefined;
      if (route) x.route = route;
      const r = o.runner(x);
      if (r) void hold({ id: r.id, session: x, harness: r.harness ?? 'claude', found: true });
    } else if (route) update([x], () => (x.route = route));
  }

  /** The proxy's binding `b` is on `route`'s credential (a refusal is any refusal). */
  const on = (b: ProxyHello['bindings'][number], route: ModelRoute | undefined) =>
    route?.mode === b.mode && (route.mode === 'refuse' || (route.profile === b.profile && route.key === b.key));

  /**
   * Settle the found runners of `xs` on `models`, once the proxy and `models` are both known, unless the proxy holds
   * their caller for this session on another credential (their own route's: kept until it arrives). The same bind
   * again changes nothing at a proxy that kept its variables, and restores them at one that restarted.
   */
  function settleFound(xs: Iterable<ModelSession> = sessions.values()) {
    if (!proxy.up || !models) return;
    const at = new Map(proxy.hello!.bindings.map((b) => [b.caller, b]));
    for (const x of xs) {
      if (x.found === undefined) continue;
      const r = o.runner(x);
      const b = r && at.get(callerOf(r.id));
      if (!r || (b && (!isNameOf(b.sessionKey, x) || !on(b, models[r.harness ?? 'claude'])))) continue;
      routed(x, undefined);
    }
  }

  function forRunner(s: SessionNames, c: HostCredentials | undefined, harness = o.runner(s)?.harness ?? 'claude'): HostCredentials | undefined {
    if (!c) return undefined;
    const slack = slackOnly(c);
    const x = sessions.find(s);
    if (x?.found !== undefined || !proxy.hello) return slack;
    const l = x && live(x);
    const refused = l?.h.harness === harness ? l.h.refused : undefined;
    const r = refused ? { reason: refused } : resolve(x, harness);
    if ('reason' in r) return { ...slack, model: { refused: r.reason } };
    const route = routeOf(x, harness) as Extract<ModelRoute, { mode: 'profile' }>;
    const { profile, key: k, owner, maxModel } = route;
    const h = harnessOf(route, harness);
    return { ...slack, model: { profile, key: k, harness: h, owner, maxModel, endpoint: { unixSocket: o.modelSocket || MODEL_SOCKET }, placeholder: proxy.hello.placeholder } };
  }

  function profiles(): ModelProfile[] | undefined {
    if (!proxy.up) return undefined;
    const codex = !!o.codexBin && existsSync(o.codexBin);
    return proxy.hello!.profiles.filter((p) => codex || Object.keys(p.harness).some((h) => h !== 'codex'));
  }

  const recheck = () => {
    const a = JSON.stringify(profiles() ?? null);
    if (a === advertised) return;
    advertised = a;
    o.rehello();
  };

  function relay(e: ProxyEvent) {
    const f = proxyEventFields(e);
    const x = e.session_key === undefined ? undefined : sessions.find({ key: e.session_key });
    if (f) o.tm.emit(e.name as never, { ...f, ...(x && traceFields(x)) } as never, e.at);
  }

  const proxy: ModelProxy = modelProxy(
    o.controlSocket,
    {
      hello(hello) {
        named.clear();
        for (const b of hello.bindings) named.set(b.caller, b.sessionKey);
        for (const [caller, h] of held) {
          h.refused = undefined;
          void bind(caller);
        }
        settleFound();
        for (const b of hello.bindings) {
          if (held.has(b.caller)) continue;
          void o.unitExists(b.caller).then((exists) => exists || held.has(b.caller) || release(b.caller));
        }
        recheck();
      },
      changed(up) {
        if (up) downLogged = false;
        recheck();
      },
      observed({ caller: _, ...m }) {
        // The gateway's name for it, whichever of its names the proxy holds.
        if (!m.sessionKey.startsWith(SPARE)) o.toGateway({ t: 'model-observed', ...m, sessionKey: sessions.find({ key: m.sessionKey })?.key ?? m.sessionKey });
      },
      event: relay,
    },
    o.proxy,
  );

  if (!o.controlSocket) log.error('SP_MODEL_PROXY is not set: the model proxy is down and no session can start');
  const watch = setInterval(() => {
    if (proxy.downSince === undefined || downLogged || Date.now() - proxy.downSince < DOWN_ERROR_MS) return;
    downLogged = true;
    log.error(`the model proxy has been down for ${Math.round((Date.now() - proxy.downSince) / 1000)} s: no session can start`);
  }, 5000);
  watch.unref();

  return {
    get up() {
      return proxy.up;
    },
    /** Seconds the proxy has been down; 0 while up (host.sample `model_proxy_down_s`). */
    downS: () => (proxy.downSince === undefined ? 0 : Math.round((Date.now() - proxy.downSince) / 1000)),
    /** For the gateway hello: the proxy's profiles this host can serve, while it is up. */
    profiles,
    /** Runner `id`, on `harness`, now serves session `s`: bind it, unless it was found after a restart (its route comes later). */
    registered(s: SessionNames, id: string, harness: HarnessName = 'claude', found = false) {
      const x = entry(s, found);
      if (found) return void ((x.found = id), settleFound([x]));
      launched.add(id);
      const h = held.get(callerOf(id));
      if (h?.id !== id || h.session !== x || h.harness !== harness) void hold({ id, session: x, harness });
    },
    /** Runner or spare `id` is gone: release its caller, unless another has it by now (`single`). Not called while the host stops. */
    closed(id: string) {
      for (const x of sessions.values()) if (x.found === id) x.found = undefined;
      launched.delete(id);
      const caller = callerOf(id);
      const h = held.get(caller);
      if (h && h.id !== id) return;
      held.delete(caller);
      release(caller);
    },
    /** Settles once the session's latest bind was answered (or there is none). */
    ready: async (s: SessionNames) => {
      const x = sessions.find(s);
      if (x) await answered(x);
    },
    /** A delivery's credentials and route for session `s` on `harness`: binds any change, resolves to what its runner gets. */
    async delivered(s: SessionNames, c: HostCredentials | undefined, route: ModelRoute | undefined, harness: HarnessName = 'claude') {
      const x = entry(s);
      if (c) x.last = c;
      routed(x, route);
      await answered(x);
      return forRunner(x, c, harness);
    },
    /** A call of the session API is about to reach the session's live runner, with no delivery: settle a found runner as a delivery without a route would; settles once its bind was answered. */
    async called(s: SessionNames) {
      const x = sessions.find(s);
      if (!x) return;
      routed(x, undefined);
      await answered(x);
    },
    /** Credentials as the session's runner (on `harness`, else its live runner's; key '' for a spare) gets them: Slack's, plus C4. */
    forRunner,
    /** The spare kind session `s` on `harness` may take (model-key.ts), if its route has one. */
    kind: (s: SessionNames, harness: HarnessName) => {
      const x = sessions.find(s);
      const h = harnessOf(x?.found !== undefined ? undefined : routeOf(x, harness), harness);
      return h === undefined ? undefined : spareKind(harness, h);
    },
    /** Spares start while the proxy is up and `models.claude` names a profile it serves for Claude. */
    canSpare: () => !o.single && proxy.up && harnessOf(models?.claude, 'claude') !== undefined,
    /** Bind spare `id` to `models.claude` before it launches; rejects if it was not bound. */
    async spare(id: string) {
      launched.add(id);
      if (await hold({ id, harness: 'claude' })) return;
      launched.delete(id);
      held.delete(id);
      release(id);
      throw new Error(`spare ${id}: the model proxy did not bind it`);
    },
    /**
     * Spare `id` becomes session `s`'s: release it, bind it to the session; rejects if it was not bound (start cold). One found after a
     * restart is a spare by its own word: it is released only from its spare name, so a session's runner that says it is a spare is refused.
     */
    async claim(id: string, s: SessionNames, harness: HarnessName) {
      if (!(await hold({ id, session: entry(s), harness, ...(!launched.has(id) && { found: true }) }))) throw new Error(`spare ${id}: the model proxy did not bind it for ${s.key}`);
    },
    /** Gateway frames: `model` and `model-request` are this module's (true); `welcome` and `credentials` are read for `models` and passed on. */
    onGateway(m: GatewayToHost): boolean {
      switch (m.t) {
        case 'welcome':
        case 'credentials': {
          const before = models?.claude;
          const on = [...held.values()].flatMap(({ session: x }) => (x && !x.route ? [x] : []));
          update(on, () => (models = m.models));
          settleFound();
          if (!isDeepStrictEqual(before, models?.claude)) for (const [caller, h] of held) if (!h.session) void bind(caller);
          return false;
        }
        case 'model':
          routed(entry({ key: m.sessionKey }), m.model);
          return true;
        case 'model-request': {
          const { t: _, ...req } = m;
          void proxy.request(req).then((r) => o.toGateway({ t: 'model-response', ...r }));
          return true;
        }
        default:
          return false;
      }
    },
    stop() {
      clearInterval(watch);
      proxy.stop();
    },
  };
}
