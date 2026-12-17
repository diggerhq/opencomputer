import { detailsOf, type State } from './surface-state'
import type { ListView, ThreadView, TrackView } from './views'

// The list as rows, in the order they are drawn, and which of them can be
// selected. The list draws from this and the keys move by it, so what J and K
// reach is what the view orders, drawn or not.

export type ListRow =
  | { kind: 'sec'; key: string; label: string }
  | { kind: 'track'; key: string; k: TrackView }
  | { kind: 'thread'; key: string; t: ThreadView; kid?: boolean }
  | { kind: 'fold'; key: string; k: TrackView }
  | { kind: 'old'; key: string; t: ThreadView }
  | { kind: 'earlier'; key: string }
  | { kind: 'oldTrack'; key: string; k: TrackView }
  | { kind: 'more'; key: string; n: number }

export function rowsOf(
  list: ListView,
  openTracks: Record<string, boolean>,
  trackEarlierOpen: Record<string, boolean>,
  earlierOpen: boolean,
  more: unknown,
): ListRow[] {
  const rows: ListRow[] = []
  if (list.tracks.length) rows.push({ kind: 'sec', key: 'sec:tracks', label: 'Tracks' })
  for (const k of list.tracks) {
    rows.push({ kind: 'track', key: `track:${k.id}`, k })
    if (!openTracks[k.id]) continue
    for (const t of k.threads) rows.push({ kind: 'thread', key: `thread:${t.id}`, t, kid: true })
    if (k.earlier > 0) rows.push({ kind: 'fold', key: `fold:${k.id}`, k })
    if (trackEarlierOpen[k.id]) for (const t of k.earlierThreads) rows.push({ kind: 'old', key: `old:${t.id}`, t })
  }
  if (list.threads.length) rows.push({ kind: 'sec', key: 'sec:threads', label: 'Threads' })
  for (const t of list.threads) rows.push({ kind: 'thread', key: `thread:${t.id}`, t })
  if (list.earlier > 0) rows.push({ kind: 'earlier', key: 'earlier' })
  if (earlierOpen) {
    for (const k of list.earlierTracks) rows.push({ kind: 'oldTrack', key: `oldTrack:${k.id}`, k })
    for (const t of list.earlierThreads) rows.push({ kind: 'old', key: `old:${t.id}`, t })
    const held = list.earlierThreads.length + list.earlierTracks.length
    if (more !== null && list.earlier > held) rows.push({ kind: 'more', key: 'more', n: list.earlier - held })
  }
  return rows
}

// A row that can be selected. `kid`: a thread under its track, which opens as
// the track's details. `old`: a row of Earlier.
export interface Nav {
  kind: 'thread' | 'track'
  id: string
  kid?: boolean
  old?: boolean
}

// What a row carries as `data-nav`.
export const navKey = (n: Nav) => `${n.kind}:${n.id}`

export function navOf(rows: ListRow[]): Nav[] {
  const out: Nav[] = []
  for (const r of rows) {
    if (r.kind === 'track') out.push({ kind: 'track', id: r.k.id })
    else if (r.kind === 'oldTrack') out.push({ kind: 'track', id: r.k.id, old: true })
    else if (r.kind === 'thread') out.push({ kind: 'thread', id: r.t.id, ...(r.kid && { kid: true }) })
    else if (r.kind === 'old') out.push({ kind: 'thread', id: r.t.id, old: true })
  }
  return out
}

type Where = Pick<State, 'loc' | 'trackTab' | 'trackThread' | 'sideHidden' | 'rows'>

// Whether a row is the open one: a track with no thread open over it, a
// thread that is open, or one whose details show beside its track.
export const selected = (s: Where, n: Nav): boolean =>
  n.kind === 'track' ? !s.loc.thread && s.loc.track === n.id : s.loc.thread === n.id || (!n.old && detailsOf(s) === n.id)

// The row `by` rows from the open one, kept inside the list; with none open,
// the first going down and the last going up.
export function neighbour(s: Where, nav: Nav[], by: number): Nav | null {
  if (!nav.length) return null
  const at = nav.findIndex((n) => selected(s, n))
  return nav[Math.max(0, Math.min(nav.length - 1, at < 0 ? (by > 0 ? 0 : nav.length - 1) : at + by))]
}
