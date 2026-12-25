// A session's events (sections 18.3, 37.1, 38.3): a window on the log's end, held by `seq` in
// memory for the life of the client, and with `keepEvents` its end in storage too, as one value
// written whole: two tabs that keep the same session replace each other's copy and never mix them,
// so what is read back has no gaps either. The window has no gaps: a
// cursor at its newer edge, a place at its older one. One rule reads it: an empty window is read
// back from past the log's end, a held one with `after`. On the socket the rules are the feed's:
// apply a pushed frame whose `from` is the cursor held, ignore one whose `to` is, read over HTTP otherwise;
// `reset` drops the events above its `seq` and reads on from its cursor.

import { transient, type Ctx } from "./ctx.js";
import { emitter, type Emitter } from "./signal.js";
import type { EventsUpdate, Stream } from "./client-interface.js";
import type { EventPage } from "./http-bodies.js";
import type { ApiEvent } from "./session-objects.js";
import type { ServerFrame } from "./socket-frames.js";

/** The events an empty window is opened with. */
const FIRST = 200;
/** Past every seq: `before` it is the log's end. */
const END = Number.MAX_SAFE_INTEGER;
/** The most a read asks for: a top-up, or a page of earlier events. */
const PAGE = 500;
/** The events kept in storage: the window's last. More than this behind, it is read again anyway. */
const KEPT = 500;
/** Storage is written at most this often: what a write misses is read again by the top-up. */
const SAVE_MS = 1000;
/** The sessions kept in storage, the last written first: its room is shared with the write queue. */
const SESSIONS = 50;
const RECENT = "ev/recent";

/** What `ev/<session>` holds: a window. */
interface Kept {
  events: ApiEvent[];
  cursor: string | null;
  before: string | null;
}

interface Log {
  id: string;
  events: Map<number, ApiEvent>;
  cursor: string | null;
  /** The `before` of the page before the window, null when nothing is before it. Null whole: the window is empty. */
  prev: { before: string | null } | null;
  subs: Emitter<EventsUpdate>;
  /** A reader may show events, though the window was emptied since: it is told when they are refused. */
  shown: boolean;
  reading: Promise<void> | null;
  again: boolean;
  /** The log's end as the socket last told it while a read was under way; undefined when it has not. */
  head?: string | null;
  /** A prefetch is reading, though nobody may be subscribed. */
  ahead: boolean;
  earlier: Promise<EventsUpdate | null> | null;
  /** A write to storage is due. */
  saving: boolean;
  /** Storage's copy has been read. */
  loaded: Promise<void>;
}

export interface Events {
  stream(sessionId: string): Stream<EventsUpdate>;
  earlier(sessionId: string): Promise<EventsUpdate | null>;
  prefetch(sessionId: string): Promise<EventsUpdate | null>;
  held(sessionId: string): Promise<EventsUpdate | null>;
  connected(): void;
  onSocket(f: ServerFrame): void;
}

const more = (log: Log) => !!log.prev?.before;
const bySeq = (a: ApiEvent, b: ApiEvent) => a.seq - b.seq;

/** `onEvents` runs before new events are emitted; what it answers runs after. */
export function createEvents(ctx: Ctx, onEvents: (sessionId: string, events: ApiEvent[]) => () => void): Events {
  const logs = new Map<string, Log>();
  const keep = !!ctx.o.keepEvents;
  const retry = ctx.backoff();

  function logOf(id: string): Log {
    let log = logs.get(id);
    if (!log) {
      log = { id, events: new Map(), cursor: null, prev: null, subs: emitter(), shown: false, reading: null, again: false, ahead: false, earlier: null, saving: false, loaded: Promise.resolve() };
      if (keep) log.loaded = load(log);
      logs.set(id, log);
    }
    return log;
  }

  const key = (log: Log) => `ev/${log.id}`;

  async function load(log: Log): Promise<void> {
    await ctx.written();
    const kept = (await ctx.o.storage.get(key(log)).catch(() => undefined)) as Kept | undefined;
    if (!kept) return;
    log.cursor = kept.cursor;
    log.prev = { before: kept.before };
    for (const e of kept.events) log.events.set(e.seq, e);
  }

  function save(log: Log): void {
    if (!keep || log.saving) return;
    log.saving = true;
    ctx.timer(() => (saves = saves.then(() => write(log))), SAVE_MS);
  }

  /** One at a time, so that no write misses another's place in `ev/recent`. */
  let saves = Promise.resolve();
  async function write(log: Log): Promise<void> {
    await ctx.written();
    const recent = ((await ctx.o.storage.get(RECENT).catch(() => undefined)) as string[] | undefined) ?? [];
    log.saving = false;
    if (!log.prev || ctx.closed) return;
    const ids = [log.id, ...recent.filter((id) => id !== log.id)];
    const all = sorted(log);
    const events = all.slice(-KEPT);
    const before = events.length < all.length ? String(events[0].seq) : log.prev.before;
    ctx.write([
      { put: key(log), value: { events, cursor: log.cursor, before } satisfies Kept },
      { put: RECENT, value: ids.slice(0, SESSIONS) },
      ...ids.slice(SESSIONS).map((id) => ({ delete: `ev/${id}` })),
    ]);
  }

  const sorted = (log: Log) => [...log.events.values()].sort(bySeq);
  const whole = (log: Log): EventsUpdate | null => (log.prev ? { events: sorted(log), reset: { seq: null }, hasEarlier: more(log) } : null);
  /** Read while someone is subscribed, or once for a prefetch. */
  const live = (log: Log) => (log.subs.size() > 0 || log.ahead) && !ctx.closed;

  /** The read of an empty window landed: the whole window, in one update that replaces what a reader holds. */
  function fill(log: Log, page: EventPage): void {
    const events = [...page.events].sort(bySeq);
    for (const e of events) log.events.set(e.seq, e);
    log.cursor = page.cursor;
    log.prev = { before: page.earlier ?? null };
    save(log);
    const after = onEvents(log.id, events);
    log.shown = true;
    log.subs.emit({ events, reset: { seq: null }, hasEarlier: more(log) });
    after();
  }

  function add(log: Log, events: ApiEvent[], cursor: string): void {
    const fresh = events.filter((e) => !log.events.has(e.seq)).sort(bySeq);
    for (const e of fresh) log.events.set(e.seq, e);
    log.cursor = cursor;
    save(log);
    const after = onEvents(log.id, fresh);
    if (fresh.length) log.subs.emit({ events: fresh, hasEarlier: more(log) });
    after();
  }

  /** Drops the events above `last` (all of them when null). With none left the window is empty, and says nothing until it is read again. */
  function drop(log: Log, last: number | null, cursor: string | null): void {
    for (const s of [...log.events.keys()]) {
      if (last === null || s > last) log.events.delete(s);
    }
    log.cursor = cursor;
    const held = log.prev !== null && log.events.size > 0;
    if (!held) log.prev = null;
    // Now, not when the window is next saved: storage must not bring back what was dropped.
    if (keep) ctx.write([{ delete: key(log) }]);
    if (held) save(log);
    if (held) log.subs.emit({ events: [], reset: { seq: last }, hasEarlier: more(log) });
  }

  const reset = (log: Log, cursor: string | null, seq: number | undefined) => drop(log, cursor === null || seq === undefined ? null : seq, cursor);

  function catchUp(log: Log): Promise<void> {
    if (!live(log)) return Promise.resolve();
    if (log.reading) {
      log.again = true;
      return log.reading;
    }
    return (log.reading = read(log).finally(() => (log.reading = null)));
  }

  async function read(log: Log): Promise<void> {
    while (live(log)) {
      log.again = false;
      log.head = undefined;
      const sent = log.cursor;
      const held = log.prev !== null;
      const q = held ? `after=${encodeURIComponent(sent ?? "")}&limit=${PAGE}` : `before=${END}&limit=${FIRST}`;
      const reply = await ctx.request(`/sessions/${log.id}/events?${q}`).catch(() => null);
      if (!live(log)) return;
      if (!reply || transient(reply.status)) {
        if (!log.subs.size()) return; // a prefetch does not wait for the network
        await retry.wait();
        continue;
      }
      retry.reset();
      if (sent !== log.cursor || held !== (log.prev !== null)) continue; // a `reset` on the socket overtook this read
      if (reply.status === 409 && reply.body?.error?.code === "reset") {
        reset(log, reply.body.error.cursor ?? null, reply.body.error.seq);
        continue;
      }
      if ((held || log.shown) && [403, 404, 410].includes(reply.status)) {
        // No longer this person's to read: what was kept of it goes, from the reader too.
        drop(log, null, null);
        log.shown = false;
        log.subs.emit({ events: [], reset: { seq: null }, hasEarlier: false });
      }
      if (reply.status !== 200) return;
      if (!held) fill(log, reply.body as EventPage);
      else {
        const page = reply.body as EventPage;
        // More than a page behind (18.3): the window is read again from the end.
        if (page.hasMore) {
          drop(log, null, sent);
          continue;
        }
        add(log, page.events, page.cursor);
      }
      // A `subd` that named the end this read reached asks for nothing more.
      if (!log.again && (log.head === undefined || log.head === log.cursor)) return;
    }
  }

  /** One page of the events before the window: what it added, or null when nothing was read. */
  async function back(log: Log): Promise<EventsUpdate | null> {
    while (!ctx.closed) {
      const prev = log.prev;
      if (!prev?.before) return null;
      const reply = await ctx.request(`/sessions/${log.id}/events?before=${encodeURIComponent(prev.before)}&limit=${PAGE}`).catch(() => null);
      if (ctx.closed) return null;
      if (!reply || transient(reply.status)) {
        if (!log.subs.size()) return null;
        await retry.wait();
        continue;
      }
      retry.reset();
      if (log.prev !== prev) return null; // the window was emptied while this was read
      if (reply.status === 409 && reply.body?.error?.code === "reset") {
        // The place before the window is gone, so the window is read again from the end.
        drop(log, null, log.cursor);
        void catchUp(log);
        return null;
      }
      if (reply.status !== 200) return null;
      const page = reply.body as EventPage;
      const fresh = page.events.filter((e) => !log.events.has(e.seq)).sort(bySeq);
      for (const e of fresh) log.events.set(e.seq, e);
      log.prev = { before: page.earlier ?? null };
      const update = { events: fresh, hasEarlier: more(log) };
      log.subs.emit(update);
      return update;
    }
    return null;
  }

  const start = (log: Log) => {
    ctx.send({ t: "sub", stream: `events:${log.id}`, after: log.cursor ?? undefined });
    void catchUp(log);
  };

  return {
    stream(sessionId) {
      return {
        subscribe(cb) {
          const log = logOf(sessionId);
          let on = true;
          void log.loaded.then(() => {
            if (!on) return;
            if (log.prev) {
              log.shown = true;
              cb({ events: sorted(log), reset: { seq: null }, hasEarlier: more(log) });
            }
            if (!log.subs.add(cb)) return;
            start(log);
          });
          return () => {
            on = false;
            if (log.subs.remove(cb)) ctx.send({ t: "unsub", stream: `events:${log.id}` });
          };
        },
      };
    },
    earlier(sessionId) {
      const log = logs.get(sessionId);
      if (!log) return Promise.resolve(null);
      return (log.earlier ??= back(log).finally(() => (log.earlier = null)));
    },
    async prefetch(sessionId) {
      const log = logOf(sessionId);
      await log.loaded;
      log.ahead = true;
      await catchUp(log).finally(() => (log.ahead = false));
      return whole(log);
    },
    async held(sessionId) {
      const log = logOf(sessionId);
      await log.loaded;
      return whole(log);
    },
    connected() {
      for (const log of logs.values()) if (log.subs.size()) start(log);
    },
    onSocket(f) {
      const id = f.t === "events" ? f.session : "stream" in f && f.stream.startsWith("events:") ? f.stream.slice(7) : null;
      const log = id === null ? undefined : logs.get(id);
      if (!log || !log.subs.size()) return;
      if (f.t === "events") {
        if (log.reading) log.again = true;
        else if (f.from === log.cursor) add(log, f.events, f.to);
        else if (f.to !== log.cursor) void catchUp(log);
      } else if (f.t === "subd" || f.t === "behind") {
        if (log.reading) log.head = f.head;
        else if (f.head !== log.cursor) void catchUp(log);
      } else if (f.t === "reset") {
        // Live refused the `sub` this answers (38.4), so subscribe again from what is left.
        reset(log, f.cursor, f.seq);
        start(log);
      }
    },
  };
}
