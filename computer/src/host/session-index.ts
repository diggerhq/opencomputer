// Which session a frame, a spec or a found runner is for (work 211): the host
// keeps its sessions by `cs_` id.
//
// Invariants:
// - In memory and synchronous: a call, a token and a delta look up here.
// - One entry per session: `add` answers what it displaced.
// - A spare is of no session ('') and is never in here.

/** The session something is of; '': none (a spare). */
export interface SessionNames {
  sessionId: string;
}

export function sessionIndex<T extends SessionNames>() {
  const byId = new Map<string, T>();
  return {
    find: (s: SessionNames): T | undefined => byId.get(s.sessionId),
    has: (x: T): boolean => byId.get(x.sessionId) === x,
    /** Its session's entry from now on; answers the one it took the place of. */
    add(x: T): T | undefined {
      if (!x.sessionId) throw new Error('an entry with no session');
      const old = byId.get(x.sessionId);
      byId.set(x.sessionId, x);
      return old === x ? undefined : old;
    },
    remove(x: T) {
      if (byId.get(x.sessionId) === x) byId.delete(x.sessionId);
    },
    values: () => byId.values(),
    get size() {
      return byId.size;
    },
  };
}
