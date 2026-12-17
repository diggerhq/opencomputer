// The host's keep-alive for a session whose turn journals nothing: a tool call
// that runs for minutes (a build, a test run, a sleep). The gateway's
// SessionLog moves the session's `lastActiveAt` on it, so the check that asks
// "has this work stalled?" does not take a working turn for a quiet one.
//
// Invariants:
// - Sent only while the session has a tool call open (a `tool.started` with no
//   `tool.completed`/`tool.failed`, of the turn that runs) and only after
//   `everyMs` with no journal event of the session: an event is its own sign
//   of life.
// - Stops with the turn's end, and when the writer's stream is lost (`forget`):
//   a host that cannot see the writer does not vouch for it.
// - Best effort: never journaled, never resent, lost with the link. Open calls
//   are known from the events seen since this host followed the writer; a call
//   opened before a host restart is not kept alive.

import type { JournalEvent } from '../protocol.js';

/** How long a session with an open tool call may be silent before a keep-alive goes: under the gateway's 30 s slot, so one in two is published (within a minute). */
export const KEEP_ALIVE_MS = 25_000;

const TURN_ENDS = new Set(['turn.completed', 'turn.failed', 'turn.cancelled']);

export interface KeepAliveDeps {
  /** Send the session's keep-alive now. */
  send(sessionId: string): void;
  everyMs?: number;
}

export function keepAlive(d: KeepAliveDeps) {
  const everyMs = d.everyMs ?? KEEP_ALIVE_MS;
  /** Per session with an open call: the open calls' ids and the timer of the next keep-alive. */
  const open = new Map<string, { calls: Set<string>; timer?: NodeJS.Timeout }>();

  function arm(sessionId: string) {
    const s = open.get(sessionId);
    if (!s) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      d.send(sessionId);
      arm(sessionId);
    }, everyMs);
    s.timer.unref?.();
  }

  function forget(sessionId: string) {
    clearTimeout(open.get(sessionId)?.timer);
    open.delete(sessionId);
  }

  return {
    /** A journal event of the session, as the mirror takes it. */
    event(sessionId: string, e: JournalEvent) {
      if (TURN_ENDS.has(e.type)) return forget(sessionId);
      const callId = (e.data as { callId?: unknown } | null)?.callId;
      if (e.type === 'tool.started' && typeof callId === 'string') {
        const s = open.get(sessionId) ?? { calls: new Set<string>() };
        open.set(sessionId, s);
        s.calls.add(callId);
      } else if ((e.type === 'tool.completed' || e.type === 'tool.failed') && typeof callId === 'string') {
        const s = open.get(sessionId);
        s?.calls.delete(callId);
        if (s && !s.calls.size) return forget(sessionId);
      }
      arm(sessionId);
    },
    /** The session's writer is not followed now (its stream ended, or it is gone). */
    forget,
    stop() {
      for (const id of [...open.keys()]) forget(id);
    },
  };
}
