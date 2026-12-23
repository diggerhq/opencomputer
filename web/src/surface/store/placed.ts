import type { PlaceRow, SessionRow } from '@opencomputer/sdk/computer'

const iso = (ms: number | null | undefined) => (ms == null ? null : new Date(ms).toISOString())
// A server that still keeps where a thread is on its `place` row (design 026 6.1): each field the session
// row does not carry is read from there. A field the session carries wins, so an unconfirmed write shows.
export function placedOn(s: SessionRow, p: PlaceRow | undefined): SessionRow {
  if (!p || (s.position !== undefined && s.doneAt !== undefined && s.parentSession !== undefined)) return s
  return {
    ...s,
    parentSession: s.parentSession !== undefined ? s.parentSession : p.parentSession,
    position: s.position ?? p.position,
    placedBy: s.placedBy !== undefined ? s.placedBy : p.placedBy,
    doneAt: s.doneAt !== undefined ? s.doneAt : iso(p.doneAt),
    doneBy: s.doneBy !== undefined ? s.doneBy : p.doneBy,
    outcome: s.outcome !== undefined ? s.outcome : p.outcome,
    keep: s.keep ?? p.keep,
    broughtBackAt: s.broughtBackAt !== undefined ? s.broughtBackAt : iso(p.broughtBackAt),
    earlierAt: s.earlierAt !== undefined ? s.earlierAt : iso(p.earlierAt),
  }
}
