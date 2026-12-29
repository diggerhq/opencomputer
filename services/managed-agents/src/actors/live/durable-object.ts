// LiveDurableObject (tracks and threads, spec sections 18.8, 36.4 and 38): the fan-out actor, one
// per organization (`liveOf`). It owns nothing: who is connected and what they watch is in each
// socket's attachment, so a Live woken from hibernation keeps pushing, and losing one loses no
// fact. Publishers call `publish`; the edge passes socket upgrades and `revoke`.

import { DurableObject } from "cloudflare:workers";

import {
  CLOSE_BEHIND,
  CLOSE_FORBIDDEN,
  CLOSE_PROTOCOL,
  CLOSE_UNAUTHENTICATED,
  CORE_KINDS,
  type ClientFrame,
  type ComputerWatch,
  DELTA_BACKLOG_BYTES,
  LEASE_MS,
  LEASE_RENEW_MS,
  LIVE_CHECK_MAX,
  LIVE_PROTOCOL,
  LIVE_SUBPROTOCOL,
  type LiveAttachment,
  type LiveCredentials,
  MAX_ATTACHMENT_BYTES,
  MAX_FRAME_BYTES,
  MAX_WATCHED_SESSIONS,
  type Push,
  REVALIDATE_MS,
  type ServerFrame,
  type SessionLogWatch,
  feedStream,
  upgradePrincipal,
} from "./contract.js";
import type { DeltaPush, LiveRpc } from "./contract.js";
import type { EventPush } from "../session-log/contract.js";
import type { FeedPush } from "../org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { cursor } from "../../durable/cursor.js";
import { besideHosts, type HostRegionEnv } from "../../deployment-region.js";
import { followingIn } from "../../object-moved.js";

export interface LiveEnv extends HostRegionEnv {
  SESSION_LOG: { getByName(name: string): SessionLogWatch };
  COMPUTERS: { getByName(name: string): ComputerWatch };
  /** api-edge's `LiveCredentials` entrypoint, for the credential check. */
  EDGE: LiveCredentials;
}

const EVENTS = 1;
const DELTAS = 2;
/** The most lease renewals one alarm sends, well under an invocation's subrequest limit. */
const LEASE_CALLS_MAX = 400;
/** Storage key: the last renewal the previous alarm sent, when they take turns. */
const LEASE_CURSOR = "leaseCursor";

/** One renewal: a session's events lease as one principal (`principal`), or its deltas watch on the Computer. */
interface LeaseCall {
  key: string;
  sessionId: string;
  org: string;
  principal: Principal | null;
  sockets: WebSocket[];
  /** The streams it keeps: events and deltas for a lease, deltas for a watch. */
  bits: number;
}

// The host may have closed a block or stopped keeping it before a request arrives.
// Bound both unanswered requests and gap notices to four per allowed session on average.
const MAX_REPAIRS = 4 * MAX_WATCHED_SESSIONS;
function blockKey(session: string, id: unknown): string | undefined {
  return typeof id === "string" && id.length <= 128 && session.length <= 128 ? `${session.length}:${session}${id}` : undefined;
}

interface Backlog {
  /** Skip ordinary text until the socket drains. */
  behind: boolean;
  /** The blocks it asked for whole and was not sent yet. */
  asked: Set<string>;
  /** Gaps already announced during this pause. */
  gaps: Set<string>;
  /** Credit for block answers, at most the bytes still queued. */
  wholes: number;
}
const encoder = new TextEncoder();

/** `events:<id>` or `deltas:<id>`. */
function sessionStream(stream: string): { bit: 1 | 2; sessionId: string } | null {
  const at = stream.indexOf(":");
  const sessionId = stream.slice(at + 1);
  if (at < 0 || !sessionId) return null;
  const name = stream.slice(0, at);
  return name === "events" ? { bit: EVENTS, sessionId } : name === "deltas" ? { bit: DELTAS, sessionId } : null;
}

function streamsOf(a: LiveAttachment): string[] {
  const streams = a.f ? [feedStream] : [];
  for (const [sessionId, bits] of Object.entries(a.w)) {
    if (bits & EVENTS) streams.push(`events:${sessionId}`);
    if (bits & DELTAS) streams.push(`deltas:${sessionId}`);
  }
  return streams;
}

/** The principal a lease is taken as: what the attachment kept of the one the edge verified. */
function principalOf(a: LiveAttachment): Principal {
  return {
    org: a.p.org,
    subject: a.p.subject,
    kind: a.p.kind,
    via: a.p.kind === "agent" ? "agent" : "api",
    scopes: a.p.read ? ["sessions:read", "work:read"] : ["sessions:read"],
    audiences: a.p.aud,
    ...(a.p.kind === "agent" ? { session: a.p.subject } : {}),
    admin: false,
    credential: { id: a.p.cred, expiresAt: a.p.exp || null },
  };
}

export class LiveDurableObject extends DurableObject<LiveEnv> implements LiveRpc {
  // All of it rebuilt from attachments or relearned from pushes: a cache, never a fact.
  private readonly sockets = new Map<WebSocket, LiveAttachment>();
  /** LEASE_CALLS_MAX; tests lower it. */
  leaseCallsMax = LEASE_CALLS_MAX;
  private readonly subscribers = new Map<string, Set<WebSocket>>();
  private readonly backlogs = new WeakMap<WebSocket, Backlog>();
  private readonly heads = new Map<string, string>();
  /** A failed initial watch may detach only its own subscription, never a later one. */
  private readonly starting = new WeakMap<WebSocket, Map<string, symbol>>();
  private readonly machines = new Map<string, string>();

  constructor(ctx: DurableObjectState, env: LiveEnv) {
    super(ctx, env);
    for (const socket of ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as LiveAttachment | null;
      if (attachment) this.index(socket, attachment);
    }
    // A bare ping never wakes a hibernating Live; its pong carries no clock (a `clock` ping's does).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  // ---------------------------------------------------------------- the edge

  /** The socket upgrade, with the principal the edge verified (`LiveUpgrade`). */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade.", { status: 426 });
    const principal = upgradePrincipal(request);
    if (!principal) return new Response("Unauthenticated.", { status: 401 });
    if (this.ctx.id.name && this.ctx.id.name !== principal.org) return new Response("Forbidden.", { status: 403 });
    const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim());
    if (!offered.includes(LIVE_SUBPROTOCOL)) return new Response(`Expected the ${LIVE_SUBPROTOCOL} subprotocol.`, { status: 400 });

    const attachment: LiveAttachment = {
      c: `cn_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      p: {
        org: principal.org,
        subject: principal.subject,
        kind: principal.kind,
        read: principal.scopes.includes("work:read"),
        aud: principal.audiences,
        cred: principal.credential.id,
        exp: principal.credential.expiresAt ?? 0,
      },
      h: false,
      f: false,
      w: {},
      v: Math.floor(Date.now() / 1000),
    };
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    if (!this.save(server, attachment)) {
      server.close(CLOSE_PROTOCOL, "The principal does not fit a connection.");
      return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": LIVE_SUBPROTOCOL } });
    }
    await this.arm();
    return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": LIVE_SUBPROTOCOL } });
  }

  async revoke(credentialId: string): Promise<void> {
    for (const [socket, a] of [...this.sockets]) {
      if (a.p.cred === credentialId) this.close(socket, CLOSE_UNAUTHENTICATED, "The credential was revoked.");
    }
  }

  // ---------------------------------------------------------------- publishers

  async publish(stream: string, frame: Push): Promise<{ head: string; watched?: boolean }> {
    if ("head" in frame) {
      this.heads.set(stream, frame.head);
      this.fanOut(stream, () => ({ t: "behind", stream, head: frame.head }));
      return { head: frame.head };
    }
    if (stream === feedStream) return this.publishFeed(frame as FeedPush);
    const watched = sessionStream(stream);
    if (!watched) return { head: this.heads.get(stream) ?? "" };
    if (watched.bit === DELTAS) {
      for (const delta of (frame as DeltaPush).deltas) {
        this.fanOut(stream, () => ({
          t: "delta",
          session: watched.sessionId,
          type: delta.type,
          turnId: delta.turnId,
          data: delta.data,
          offset: delta.offset,
          ...(delta.whole ? { whole: true } : {}),
          ...(typeof delta.at === "number" ? { at: delta.at, hops: { ...delta.hops, l: Date.now() } } : {}),
        }));
      }
      // A socket is indexed before its watch is sent to the Computer (`subscribe`), so `false` is never said after that watch left.
      return { head: "", watched: !!this.subscribers.get(stream)?.size };
    }
    const push = frame as EventPush;
    this.heads.set(stream, push.to);
    const text = JSON.stringify({ t: "events", session: watched.sessionId, from: push.from, to: push.to, events: push.events } satisfies ServerFrame);
    // Too large for a frame: the readers are told the head and read over HTTP.
    const sent = encoder.encode(text).length <= MAX_FRAME_BYTES ? text : JSON.stringify({ t: "behind", stream, head: push.to } satisfies ServerFrame);
    for (const socket of this.subscribers.get(stream) ?? []) this.sendText(socket, sent);
    return { head: push.to };
  }

  private publishFeed(push: FeedPush): { head: string } {
    this.heads.set(feedStream, push.to);
    for (const socket of this.subscribers.get(feedStream) ?? []) {
      const a = this.sockets.get(socket);
      if (!a) continue;
      const sees = (row: { kind: string; audience: string }): boolean => a.p.aud.includes(row.audience) && (!a.k || a.k.includes(row.kind));
      // A socket that did not announce `things` is sent the range as tracks and places (org/legacy-projection.ts).
      const of = a.t ? push : (push.legacy ?? push);
      // Every range goes to every subscriber, with no rows when none is theirs, so a filtered
      // reader can still tell a gap from nothing (section 18.4).
      const frame: ServerFrame = {
        t: "feed",
        from: push.from,
        to: push.to,
        // A row's audience is Live's to filter by, not the client's to read (spec 35.1).
        rows: of.rows.filter(sees).map(({ audience: _audience, ...row }) => row),
        gone: of.gone.filter(sees).map(({ kind, id }) => ({ kind, id })),
        version: push.version,
      };
      const text = JSON.stringify(frame);
      this.sendText(socket, encoder.encode(text).length <= MAX_FRAME_BYTES ? text : JSON.stringify({ t: "behind", stream: feedStream, head: push.to } satisfies ServerFrame));
    }
    return { head: push.to };
  }

  // ---------------------------------------------------------------- sockets

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string" || message.length > MAX_FRAME_BYTES) return this.close(socket, CLOSE_PROTOCOL, "Frames are JSON text of at most 64 kB.");
    let frame: ClientFrame;
    try {
      frame = JSON.parse(message) as ClientFrame;
    } catch {
      return this.close(socket, CLOSE_PROTOCOL, "Frames are JSON text.");
    }
    const a = this.attachment(socket);
    if (!a || !frame || typeof frame !== "object") return this.close(socket, CLOSE_PROTOCOL, "Not a frame.");
    if (frame.t === "ping") return this.send(socket, { t: "pong", now: Date.now(), ...(Number.isSafeInteger(frame.clock) ? { clock: frame.clock } : {}) });
    if (frame.t === "hello") {
      if (frame.protocol !== LIVE_PROTOCOL) return this.close(socket, CLOSE_PROTOCOL, `This is protocol ${LIVE_PROTOCOL}.`);
      this.save(socket, { ...a, h: true, ...(frame.things === true ? { t: 1 as const } : {}) });
      return this.send(socket, {
        t: "ready",
        connectionId: a.c,
        protocol: LIVE_PROTOCOL,
        org: a.p.org,
        subject: a.p.subject,
        expiresAt: a.p.exp ? new Date(a.p.exp).toISOString() : null,
        limits: { sessions: MAX_WATCHED_SESSIONS, frameBytes: MAX_FRAME_BYTES },
      });
    }
    if (!a.h) return this.close(socket, CLOSE_PROTOCOL, "The first frame is hello.");
    switch (frame.t) {
      case "sub":
        return this.subscribe(socket, a, frame);
      case "unsub":
        return this.unsubscribe(socket, frame.stream);
      case "block": {
        if (typeof frame.session !== "string" || typeof frame.blockId !== "string" || !((a.w[frame.session] ?? 0) & DELTAS)) return;
        const key = blockKey(frame.session, frame.blockId);
        if (key) {
          const { asked } = this.backlog(socket);
          if (!asked.has(key) && asked.size >= MAX_REPAIRS) asked.delete(asked.values().next().value!);
          asked.add(key);
        }
        this.ctx.waitUntil(this.computer(a.p.org, frame.session).block(frame.session, frame.blockId).catch(() => undefined));
        return;
      }
      case "auth":
        return this.renew(socket, frame.token);
      default:
        return this.send(socket, { t: "error", code: "unknown_frame", message: "Unknown frame." });
    }
  }

  override async webSocketClose(socket: WebSocket): Promise<void> {
    this.forget(socket);
  }

  override async webSocketError(socket: WebSocket): Promise<void> {
    this.forget(socket);
  }

  private async subscribe(socket: WebSocket, a: LiveAttachment, frame: Extract<ClientFrame, { t: "sub" }>): Promise<void> {
    const stream = frame.stream;
    const watched = typeof stream === "string" ? sessionStream(stream) : null;
    if (stream !== feedStream && !watched) return this.send(socket, { t: "error", code: "unknown_stream", message: "Unknown stream." });
    if (frame.after !== undefined && (!watched || watched.bit === EVENTS)) {
      // A cursor that cannot be read, or of another stream: its position does not exist.
      if (typeof frame.after !== "string" || !cursor.read(watched ? "e" : "f", frame.after)) return this.send(socket, { t: "reset", stream, cursor: null });
    }

    if (!watched) {
      const asked = Array.isArray(frame.kinds) ? frame.kinds.filter((k) => typeof k === "string") : null;
      const kinds = a.p.read ? asked : (asked ?? CORE_KINDS).filter((k) => CORE_KINDS.includes(k));
      const next: LiveAttachment = { ...a, f: true };
      if (kinds) next.k = kinds;
      else delete next.k;
      if (!this.save(socket, next)) return this.send(socket, { t: "error", code: "too_many_subscriptions", message: "Too many subscriptions." });
      return this.send(socket, { t: "subd", stream, head: this.heads.get(feedStream) ?? null });
    }

    const { bit, sessionId } = watched;
    const tooMany = (): void =>
      this.send(socket, { t: "error", code: "too_many_subscriptions", message: `A connection watches at most ${MAX_WATCHED_SESSIONS} sessions.` });
    const fits = (now: LiveAttachment): boolean => now.w[sessionId] !== undefined || Object.keys(now.w).length < MAX_WATCHED_SESSIONS;
    if (!fits(a)) return tooMany();
    const until = Date.now() + LEASE_MS;
    const before = this.heads.get(`events:${sessionId}`);
    let lease: { head: string; machine?: string } | null;
    try {
      lease = await this.log(sessionId).watch(principalOf(a), until);
    } catch {
      return this.send(socket, { t: "detached", stream, reason: "unavailable" });
    }
    if (!lease) return this.send(socket, { t: "detached", stream, reason: "forbidden" });
    // Indexed only once the lease grants it, so a socket is never sent a session it may not read.
    // Subscribe, then read (section 18.2) still holds: what was published meanwhile moved the
    // head, `subd` carries that head, and the client reads up to it over HTTP after `subd`.
    const now = this.attachment(socket);
    if (!now) return;
    if (!fits(now) || !this.save(socket, { ...now, w: { ...now.w, [sessionId]: ((now.w[sessionId] ?? 0) | bit) as 1 | 2 | 3 } })) return tooMany();
    if (lease.machine) this.machines.set(sessionId, lease.machine);
    if (this.heads.get(`events:${sessionId}`) === before) this.heads.set(`events:${sessionId}`, lease.head);
    if (bit === DELTAS) this.ctx.waitUntil(this.startWatch(socket, a.p.org, sessionId, until));
    this.send(socket, { t: "subd", stream, head: this.heads.get(`events:${sessionId}`) ?? lease.head });
    await this.arm();
  }

  /** A missed watch can leave the Computer suppressing text until renewal. Try a fresh stub
   * once, off the subscribe path, then let the client reconnect and resubscribe. The SDK ignores a deltas-only detach. */
  private async startWatch(socket: WebSocket, org: string, sessionId: string, until: number): Promise<void> {
    const pending = this.starting.get(socket) ?? new Map<string, symbol>();
    this.starting.set(socket, pending);
    const token = Symbol();
    pending.set(sessionId, token);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.computer(org, sessionId).watch(sessionId, until);
          return;
        } catch {
          if (pending.get(sessionId) !== token || !this.attachment(socket)) return;
        }
      }
      this.close(socket, CLOSE_BEHIND, "Live text unavailable. Reconnect to resume.");
    } finally {
      if (pending.get(sessionId) === token) pending.delete(sessionId);
    }
  }

  private unsubscribe(socket: WebSocket, stream: string): void {
    const a = this.attachment(socket);
    if (!a) return;
    if (stream === feedStream) {
      const next: LiveAttachment = { ...a, f: false };
      delete next.k;
      this.save(socket, next);
      return;
    }
    const watched = typeof stream === "string" ? sessionStream(stream) : null;
    if (watched) this.drop(socket, watched.sessionId, watched.bit);
  }

  /** Removes one stream of a session from a socket's attachment, as it is now. */
  private drop(socket: WebSocket, sessionId: string, bit: 1 | 2): void {
    const a = this.attachment(socket);
    if (!a || !a.w[sessionId]) return;
    const w = { ...a.w };
    if (bit === DELTAS) this.starting.get(socket)?.delete(sessionId);
    const left = w[sessionId]! & ~bit;
    if (left) w[sessionId] = left as 1 | 2;
    else delete w[sessionId];
    this.save(socket, { ...a, w });
  }

  /** An `auth` frame: renews the credential, never widens it (section 18.7). */
  private async renew(socket: WebSocket, token: string): Promise<void> {
    const principal = typeof token === "string" ? await this.edge(async (edge) => ({ principal: await edge.principal(token) })) : null;
    if (principal === null) return this.send(socket, { t: "error", code: "unavailable", message: "The credential could not be checked." });
    const a = this.attachment(socket);
    if (!a) return;
    const p = principal.principal;
    if (!p) return this.close(socket, CLOSE_UNAUTHENTICATED, "The credential does not verify.");
    if (p.org !== a.p.org || p.subject !== a.p.subject) return this.close(socket, CLOSE_FORBIDDEN, "A connection keeps its principal.");
    this.save(socket, { ...a, p: { ...a.p, cred: p.credential.id, exp: p.credential.expiresAt ?? 0 }, v: Math.floor(Date.now() / 1000) });
    await this.arm();
  }

  // ---------------------------------------------------------------- the alarm: leases, expiry, revalidation

  override async alarm(): Promise<void> {
    const now = Date.now();
    for (const [socket, a] of [...this.sockets]) {
      if (a.p.exp && a.p.exp <= now) this.close(socket, CLOSE_UNAUTHENTICATED, "The credential expired.");
    }
    await Promise.all([this.renewLeases(now), this.revalidate(now)]);
    await this.arm();
  }

  /**
   * Leases are renewed once per session and principal (a session's events lease as each distinct
   * subscriber, so one who lost the right stops receiving it) and once per session watched for deltas,
   * never once per socket. At most LEASE_CALLS_MAX calls go out per alarm: past that the calls take
   * turns, from where the last alarm stopped (kept in storage), and the alarm comes round sooner. A
   * renewal that fails detaches its streams as `unavailable`, so the clients subscribe again rather
   * than wait on a lease that lapsed.
   */
  private async renewLeases(now: number): Promise<void> {
    const until = now + LEASE_MS;
    const all = this.leaseCalls();
    if (all.length === 0) return;
    const after = all.length > this.leaseCallsMax ? ((await this.ctx.storage.get<string>(LEASE_CURSOR)) ?? "") : "";
    const from = all.findIndex((call) => call.key > after);
    const ordered = from <= 0 ? all : [...all.slice(from), ...all.slice(0, from)];
    const calls = ordered.slice(0, this.leaseCallsMax);
    if (all.length > this.leaseCallsMax) await this.ctx.storage.put(LEASE_CURSOR, calls[calls.length - 1]!.key);
    await Promise.all(
      calls.map(async (call) => {
        let lease: { head: string; machine: string } | null | void;
        try {
          lease = call.principal
            ? await this.log(call.sessionId).watch(call.principal, until)
            : await this.computer(call.org, call.sessionId).watch(call.sessionId, until);
        } catch {
          return this.detach(call, "unavailable");
        }
        if (lease === null) this.detach(call, "forbidden");
      }),
    );
  }

  /** The renewals the sockets need now, in a stable order: per session and principal for events, per session for deltas. */
  private leaseCalls(): LeaseCall[] {
    const calls = new Map<string, LeaseCall>();
    for (const [socket, a] of this.sockets) {
      for (const [sessionId, bits] of Object.entries(a.w)) {
        const lease = `${sessionId}\u0000l\u0000${a.p.subject}\u0000${a.p.cred}`;
        let call = calls.get(lease);
        if (!call) calls.set(lease, (call = { key: lease, sessionId, org: a.p.org, principal: principalOf(a), sockets: [], bits: EVENTS | DELTAS }));
        call.sockets.push(socket);
        if (!(bits & DELTAS)) continue;
        const deltas = `${sessionId}\u0000d`;
        let watch = calls.get(deltas);
        if (!watch) calls.set(deltas, (watch = { key: deltas, sessionId, org: a.p.org, principal: null, sockets: [], bits: DELTAS }));
        watch.sockets.push(socket);
      }
    }
    return [...calls.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  }

  /** A renewal that did not take: its sockets' streams of that session are dropped and they are told. */
  private detach(call: LeaseCall, reason: "forbidden" | "unavailable"): void {
    for (const socket of call.sockets) {
      const bits = this.attachment(socket)?.w[call.sessionId] ?? 0;
      for (const bit of [EVENTS, DELTAS] as const) {
        if (!(bits & bit & call.bits)) continue;
        this.drop(socket, call.sessionId, bit);
        this.send(socket, { t: "detached", stream: `${bit === EVENTS ? "events" : "deltas"}:${call.sessionId}`, reason });
      }
    }
  }

  private async revalidate(now: number): Promise<void> {
    const due = new Set<string>();
    for (const a of this.sockets.values()) {
      if (a.v * 1000 + REVALIDATE_MS <= now) due.add(a.p.cred);
    }
    if (due.size === 0) return;
    const ids = [...due].slice(0, LIVE_CHECK_MAX);
    const revoked = await this.edge((edge) => edge.revoked(ids));
    if (!revoked) return;
    const seconds = Math.floor(now / 1000);
    for (const [socket, a] of [...this.sockets]) {
      if (!ids.includes(a.p.cred)) continue;
      if (revoked.includes(a.p.cred)) this.close(socket, CLOSE_UNAUTHENTICATED, "The credential was revoked.");
      else this.save(socket, { ...a, v: seconds });
    }
  }

  /** One alarm for the nearest of: a lease renewal, a credential's expiry, the next revalidation. */
  private async arm(): Promise<void> {
    if (this.sockets.size === 0) return this.ctx.storage.deleteAlarm();
    const now = Date.now();
    let next = Infinity;
    const leases = this.leaseCalls().length;
    // More renewals than one alarm sends: the alarm comes round often enough that each is renewed every LEASE_RENEW_MS.
    const every = leases > this.leaseCallsMax ? Math.max(1_000, Math.floor(LEASE_RENEW_MS / Math.ceil(leases / this.leaseCallsMax))) : LEASE_RENEW_MS;
    for (const a of this.sockets.values()) {
      if (Object.keys(a.w).length > 0) next = Math.min(next, now + every);
      if (a.p.exp) next = Math.min(next, a.p.exp);
      next = Math.min(next, a.v * 1000 + REVALIDATE_MS);
    }
    if (next === Infinity) return this.ctx.storage.deleteAlarm();
    const armed = await this.ctx.storage.getAlarm();
    if (armed === null || armed > next || armed < now) await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
  }

  // ---------------------------------------------------------------- mechanics

  private computer(org: string, sessionId: string): ComputerWatch {
    // The organization's first machine is named by the organization's id (section 34.1).
    return besideHosts(this.env.COMPUTERS, this.machines.get(sessionId) ?? org, this.env);
  }

  /** A session's log by its name, following a move as every other caller of a log does (actors/addresses.ts `logOf`). */
  private log(sessionId: string): SessionLogWatch {
    return followingIn("log", this.env.SESSION_LOG, sessionId);
  }

  /** The edge's credential check; null when it cannot be asked. */
  private async edge<T>(ask: (edge: LiveCredentials) => Promise<T>): Promise<T | null> {
    try {
      return await ask(this.env.EDGE);
    } catch {
      return null;
    }
  }

  private attachment(socket: WebSocket): LiveAttachment | null {
    return this.sockets.get(socket) ?? null;
  }

  /** Writes a socket's attachment and re-indexes it; false when it would pass the attachment's limit. */
  private save(socket: WebSocket, next: LiveAttachment): boolean {
    // JSON is no shorter than the runtime's own serialization of the same value, so this errs low.
    if (encoder.encode(JSON.stringify(next)).length >= MAX_ATTACHMENT_BYTES) return false;
    try {
      socket.serializeAttachment(next);
    } catch {
      return false;
    }
    this.forget(socket);
    this.index(socket, next);
    return true;
  }

  private index(socket: WebSocket, a: LiveAttachment): void {
    this.sockets.set(socket, a);
    for (const stream of streamsOf(a)) {
      const set = this.subscribers.get(stream) ?? new Set();
      this.subscribers.set(stream, set);
      set.add(socket);
    }
  }

  private forget(socket: WebSocket): void {
    const a = this.sockets.get(socket);
    if (!a) return;
    this.sockets.delete(socket);
    for (const stream of streamsOf(a)) {
      const set = this.subscribers.get(stream);
      set?.delete(socket);
      if (set?.size === 0) this.subscribers.delete(stream);
    }
  }

  private backlog(socket: WebSocket): Backlog {
    let backlog = this.backlogs.get(socket);
    if (!backlog) this.backlogs.set(socket, (backlog = { behind: false, asked: new Set(), gaps: new Set(), wholes: 0 }));
    return backlog;
  }

  private fanOut(stream: string, frame: () => ServerFrame): void {
    const sockets = this.subscribers.get(stream);
    if (!sockets?.size) return;
    const f = frame();
    const text = JSON.stringify(f);
    if (f.t !== "delta") {
      for (const socket of sockets) this.sendText(socket, text);
      return;
    }

    // All watchers get a block answer. Only those replies get extra room: the first
    // fragment of *every* ordinary block is also marked whole.
    const data = f.data as { blockId?: string; text?: string } | null;
    const whole = f.whole && blockKey(f.session, data?.blockId);
    let replyBytes = 0;
    if (whole) {
      for (const socket of sockets) {
        if (!this.backlogs.get(socket)?.asked.has(whole)) continue;
        replyBytes = encoder.encode(text).length;
        break;
      }
    }
    for (const socket of sockets) {
      // Hibernating Cloudflare sockets expose this. Older self-hosted runtimes do not.
      const held = (socket as { bufferedAmount?: number }).bufferedAmount ?? 0;
      let b = this.backlogs.get(socket);
      if (!b && !replyBytes && held <= DELTA_BACKLOG_BYTES) {
        this.sendText(socket, text);
        continue;
      }
      b ??= this.backlog(socket);
      b.wholes = Math.min(b.wholes, held);
      if (!held) {
        b.behind = false;
        b.gaps.clear();
      } else if (held > DELTA_BACKLOG_BYTES + b.wholes) b.behind = true;

      // A reader waiting for a whole ignores further fragments until that answer.
      const requested = whole && b.asked.delete(whole);
      if (requested) b.gaps.delete(whole);
      if (!b.behind || requested) {
        b.wholes += replyBytes;
        this.sendText(socket, text);
        continue;
      }

      // This could be the last fragment before a pause. Queue just its end offset
      // once per block. On reading it the SDK and opc request the whole, even if
      // no further text arrives. Events and tool output have no such repair.
      if (typeof data?.text !== "string" || !data.text || b.gaps.size >= MAX_REPAIRS) continue;
      const key = blockKey(f.session, data.blockId);
      if (!key || b.gaps.has(key) || b.asked.has(key)) continue;
      b.gaps.add(key);
      this.send(socket, {
        t: "delta",
        session: f.session,
        type: f.type,
        turnId: f.turnId,
        data: { blockId: data.blockId, text: "" },
        offset: f.offset + data.text.length,
      });
    }
  }

  private send(socket: WebSocket, frame: ServerFrame): void {
    this.sendText(socket, JSON.stringify(frame));
  }

  private sendText(socket: WebSocket, text: string): void {
    try {
      socket.send(text);
    } catch {
      // A socket that cannot take a frame is gone; its reader resumes from its cursor.
      this.forget(socket);
    }
  }

  private close(socket: WebSocket, code: number, reason: string): void {
    this.forget(socket);
    try {
      socket.close(code, reason);
    } catch {
      // Already closed.
    }
  }
}
