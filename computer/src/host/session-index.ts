// Which session a frame, a spec or a found runner is for (work 211, piece C):
// the host keeps its sessions by `cs_` id, while protocol 8 and the model
// proxy still name them by key. This file is the one place that goes from a
// key to an id and back.
//
// Goes with the wire release (W1b, once the floor is 9): `named`, `key` in the
// index and in `SessionNames`, and the fallback for a session without an id.
//
// Invariants:
// - In memory and synchronous: a delivery, a token and a delta look up here.
// - One entry per session: `add` answers what it displaced under either name.
// - An id is never guessed from a key that is not one.

import type { RoleSpec, SessionSpec } from '../protocol.js';
import { isSessionId } from '../session-ids.js';

/** A session as protocol 8 names it. */
export interface SessionNames {
  key: string;
  sessionId?: string;
}

/** Its `cs_` id: the one given, else a key that is one (a session created over the API). */
export const idOf = (s: SessionNames): string | undefined => s.sessionId ?? (isSessionId(s.key) ? s.key : undefined);

/**
 * The names of a runner found running: `writes`, the session it says it writes; else its record's; else its key.
 * Whether the host takes it for that session is `register`'s to say (main.ts `writerOf`).
 */
export function foundNames(key: string, writes: string | undefined, record?: SessionNames): SessionNames {
  return { key, sessionId: writes ?? (record && idOf(record)) ?? idOf({ key }) };
}

const sameRole = (a: RoleSpec, b: RoleSpec) => a.name === b.name && (a.name !== 'track' || b.name !== 'track' || a.trackId === b.trackId);

/** The spec of a `start`, its role the spec's own; 8 also says it beside the spec. Undefined when the two differ: a role selects the session's tools, so neither is taken. */
export function specOfStart(m: { session: SessionSpec; role?: RoleSpec | null }): SessionSpec | undefined {
  const { role } = m.session;
  if (role && m.role && !sameRole(role, m.role)) return undefined;
  return { ...m.session, role: role ?? m.role ?? null };
}

export function sessionIndex<T extends SessionNames>() {
  const byId = new Map<string, T>();
  const byKey = new Map<string, T>();
  const remove = (x: T) => {
    for (const [name, e] of byId) if (e === x) byId.delete(name);
    if (byKey.get(x.key) === x) byKey.delete(x.key);
  };
  return {
    /** The session's entry: by its id, else by its key (an entry from before its session had this id). */
    find(s: SessionNames): T | undefined {
      const id = idOf(s);
      return (id && byId.get(id)) || byKey.get(s.key);
    },
    /** Of a frame that says a key only. */
    named: (key: string): T | undefined => byKey.get(key),
    has: (x: T): boolean => byKey.get(x.key) === x,
    /** Its session's entry from now on; answers those it took the place of. */
    add(x: T): T[] {
      const id = idOf(x);
      const old = [...new Set([id && byId.get(id), byKey.get(x.key)])].filter((e): e is T => !!e && e !== x);
      for (const e of old) remove(e);
      if (id) byId.set(id, x);
      byKey.set(x.key, x);
      return old;
    },
    /** An entry from before its session had an id gets it from the first spec that says it; one that has an id keeps it. */
    bind(x: T, s: SessionNames) {
      const id = idOf(s);
      if (!id || idOf(x) || byId.has(id)) return;
      x.sessionId = id;
      byId.set(id, x);
    },
    remove,
    values: () => byKey.values(),
    get size() {
      return byKey.size;
    },
  };
}
