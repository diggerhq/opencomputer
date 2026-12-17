import type { AreaRow, Instant, LastExchange, OpRow, ResultRow, SessionRow, WorkRow } from '@opencomputer/sdk/computer'
import type { AreaRows } from './area-rows'
import { opLine, workTitle } from './area-views'
import { clock, daysAgo, elapsed, ms } from './times'

// The rules of the box (design 025 sections 5.3, 8.12.4 "The target" and
// 8.12.7): what it talks to, what a send becomes, and the words of the strip
// above it. Pure functions; the store calls them and the components draw them.

// The box's one draft (8.12.7). It follows the box, never the target.
export const BOX_DRAFT = 'box'

export type Sel = { kind: 'work' | 'ask' | 'result'; id: string }

export type Target =
  | { to: 'area'; area: string }
  | { to: 'work'; work: string }
  // "New work here".
  | { to: 'new'; area: string }
  // The box answers this ask.
  | { to: 'ask'; ask: string }

export const sameTarget = (a: Target | null, b: Target | null): boolean => JSON.stringify(a) === JSON.stringify(b)

// The area a target is in; null when its row is not held.
export function targetArea(t: Target, rows: AreaRows): string | null {
  if (t.to === 'area' || t.to === 'new') return t.area
  if (t.to === 'work') return rows.work.get(t.work)?.areaId ?? null
  const ask = rows.ask.get(t.ask)
  return ask ? (ask.areaId ?? (ask.workId ? (rows.work.get(ask.workId)?.areaId ?? null) : null)) : null
}

// The session a target's words go to; null for an area not used yet, and for "new work here".
export function targetSession(t: Target, rows: AreaRows): string | null {
  if (t.to === 'area') return rows.area.get(t.area)?.sessionId ?? null
  if (t.to === 'work') return rows.work.get(t.work)?.sessionId ?? null
  if (t.to === 'ask') return rows.ask.get(t.ask)?.sessionId ?? null
  return null
}

// The target after the selection changed. Selecting work points the box at
// it, an ask at the ask ("answering"), a made thing at the work that made it.
// Clearing the selection returns the box to the open area. While the draft
// holds files the target is pinned: a file was uploaded to one session.
export function targetOnSelect(current: Target | null, sel: Sel | null, rows: AreaRows, area: string, pinned: boolean): Target {
  if (pinned && current) return current
  if (!sel) return { to: 'area', area }
  if (sel.kind === 'work') return { to: 'work', work: sel.id }
  if (sel.kind === 'ask') return { to: 'ask', ask: sel.id }
  const work = rows.session.get(rows.result.get(sel.id)?.sessionId ?? '')?.workId
  return work ? { to: 'work', work } : { to: 'area', area }
}

// One step back (the chip's × or Backspace in an empty box): from an ask to
// its work, from work to its area, from "new work here" to the area. An area
// is the end: the same target comes back.
export function stepBack(t: Target, rows: AreaRows, openArea: string): Target {
  if (t.to === 'ask') {
    const ask = rows.ask.get(t.ask)
    if (ask?.workId) return { to: 'work', work: ask.workId }
    return { to: 'area', area: ask?.areaId ?? openArea }
  }
  if (t.to === 'work') return { to: 'area', area: rows.work.get(t.work)?.areaId ?? openArea }
  if (t.to === 'new') return { to: 'area', area: t.area }
  return t
}

// A target whose row has gone is the open area's.
export function validTarget(t: Target | null, rows: AreaRows, openArea: string): Target {
  const fallback: Target = { to: 'area', area: openArea }
  if (!t) return fallback
  if (t.to === 'area' || t.to === 'new') return rows.area.has(t.area) ? t : fallback
  if (t.to === 'work') return rows.work.has(t.work) ? t : fallback
  return rows.ask.get(t.ask)?.state === 'open' ? t : stepBack(t, rows, openArea)
}

export interface Chip {
  // What the chip reads: "GTM", "CRM cleanup", "New work in GTM", "answering: …".
  text: string
  // Named too when the target is in another area than the open one.
  area: string | null
  // An area's own chip has nothing to clear back to.
  clearable: boolean
  pinned: boolean
}

export function chipOf(t: Target, rows: AreaRows, openArea: string | null, pinned = false): Chip {
  const areaName = (id: string | null) => (id ? (rows.area.get(id)?.name ?? 'an area') : 'an area')
  const inArea = targetArea(t, rows)
  const other = inArea && openArea && inArea !== openArea ? areaName(inArea) : null
  if (t.to === 'area') return { text: areaName(t.area), area: null, clearable: false, pinned }
  if (t.to === 'new') return { text: `New work in ${areaName(t.area)}`, area: null, clearable: true, pinned }
  if (t.to === 'work') return { text: workTitle(rows.work.get(t.work)), area: other, clearable: true, pinned }
  return { text: `answering: ${rows.ask.get(t.ask)?.line ?? 'an ask'}`, area: other, clearable: true, pinned }
}

// What Enter does with the draft, by target. A line to work whose session is
// busy is steered into the running turn; a line to an area queues behind what
// it is doing; "send now" interrupts, and means nothing else. Text to an ask
// is that ask's answer and runs no change an option carries.
export type Send =
  | { kind: 'turn'; to: 'area' | 'work'; area: string | null; work: string | null; session: string | null; ifBusy: 'steer' | 'queue' | 'interrupt' }
  | { kind: 'start'; area: string }
  | { kind: 'answer'; ask: string }

export function sendPlan(t: Target, rows: AreaRows, now: boolean): Send {
  if (t.to === 'new') return { kind: 'start', area: t.area }
  if (t.to === 'ask') return { kind: 'answer', ask: t.ask }
  if (t.to === 'work')
    return {
      kind: 'turn',
      to: 'work',
      area: rows.work.get(t.work)?.areaId ?? null,
      work: t.work,
      session: targetSession(t, rows),
      ifBusy: now ? 'interrupt' : 'steer',
    }
  return { kind: 'turn', to: 'area', area: t.area, work: null, session: targetSession(t, rows), ifBusy: now ? 'interrupt' : 'queue' }
}

// ---- the strip: the last exchange with the target ----

// A line said here that the server has not confirmed yet.
export interface Sending {
  turnId: string
  session: string
  text: string
  at: number
  // ⌘⏎.
  now: boolean
  failed: boolean
}

export interface StripLine {
  text: string
  // The one control the line may carry.
  action: 'send-now' | 'retry' | null
  // `alert` is announced assertively: a line that could not be delivered.
  tone: 'muted' | 'alert' | 'reply'
  // A clock runs in it: redraw each second.
  live: boolean
}

export interface Strip {
  turnId: string
  words: string
  // When the words were said, when this device knows.
  at: number | null
  line: StripLine | null
  // The reply is longer than its first line.
  more: boolean
}

const busy = (s: SessionRow | null) => !!s && (s.status === 'running' || s.status === 'starting')

export function stripOf(a: {
  exchange: LastExchange | null
  sending: Sending | null
  session: SessionRow | null
  // An area's session queues; a work's is steered.
  to: 'area' | 'work'
  // The area's or the work's name, for "waking GTM…".
  name: string
  now: number
  online: boolean
  // What the session is doing, in a word, when the live status says.
  doing: string | null
  // When the words were said and the turn began, as this device saw them.
  saidAt: number | null
  workingSince: number | null
}): Strip | null {
  const { exchange: ex, sending } = a
  // Not yet confirmed by the server: the row does not carry this turn.
  if (sending && ex?.turnId !== sending.turnId) {
    let line: StripLine | null = null
    if (sending.failed) line = { text: 'could not be delivered', action: 'retry', tone: 'alert', live: false }
    else if (!a.online) line = { text: 'unsent · will send when you are back online', action: null, tone: 'muted', live: false }
    else if (a.now - sending.at >= 1500) line = { text: 'sending…', action: null, tone: 'muted', live: false }
    return { turnId: sending.turnId, words: sending.text, at: sending.at, line, more: false }
  }
  if (!ex) return null
  const base = { turnId: ex.turnId, words: ex.input, at: a.saidAt, more: false }
  switch (ex.state) {
    case 'received': {
      const queued = a.to === 'area' && busy(a.session) && a.session?.activeTurnId !== ex.turnId
      return {
        ...base,
        line: queued
          ? { text: 'queued behind what it is doing', action: 'send-now', tone: 'muted', live: false }
          : { text: 'sent', action: null, tone: 'muted', live: false },
      }
    }
    case 'starting':
      return { ...base, line: { text: `waking ${a.name}…`, action: null, tone: 'muted', live: false } }
    case 'working': {
      const since = a.workingSince ?? a.saidAt
      const clockText = since !== null ? ` ${elapsed(since, a.now)}` : ''
      return { ...base, line: { text: `${a.doing ?? 'Working'}…${clockText}`, action: null, tone: 'muted', live: true } }
    }
    case 'replied': {
      const reply = (ex.reply ?? '').trim()
      const whole = a.session?.lastTurn?.id === ex.turnId || !a.session?.lastTurn ? (a.session?.lastText ?? '').trim() : ''
      const more = reply.length >= 300 || (whole.length > reply.length && whole.startsWith(reply))
      return { ...base, more, line: { text: reply, action: null, tone: 'reply', live: false } }
    }
    case 'failed':
      return { ...base, line: { text: 'could not be delivered', action: 'retry', tone: 'alert', live: false } }
  }
}

// ---- the placing line: what the person's line became ----

export interface Placing {
  parts: {
    // "started 'CRM cleanup'", "handed to 'Design-partner calls'", "moved to Billing".
    text: string
    // The op to undo; null where there is nothing to undo (a hand-on is corrected, not undone).
    undo: string | null
  }[]
  // The work the line started, which "not this?" undoes or moves.
  started: string | null
  // What the turn made, named on the strip as chips.
  made: ResultRow[]
}

const PLACES = new Set(['work.start', 'work.move', 'session.tell', 'area.create'])

export function placingOf(ops: readonly OpRow[] | undefined, rows: AreaRows): Placing | null {
  const live = (ops ?? []).filter((o) => !o.undoneBy)
  const parts = live
    .filter((o) => PLACES.has(String(o.name)))
    .map((o) => {
      const name = String(o.name)
      const text = name === 'work.move' ? opLine(o, rows).replace(/^moved '.*' to /, 'moved to ') : opLine(o, rows)
      return { text, undo: name === 'session.tell' || o.inverse === null || o.inverse === undefined ? null : o.id }
    })
  const made = live
    .filter((o) => String(o.name) === 'result.add')
    .map((o) => rows.result.get(String((o.args as { id?: string }).id ?? '')))
    .filter((r): r is ResultRow => !!r)
  const started = live.find((o) => String(o.name) === 'work.start')?.workId ?? null
  return parts.length || made.length ? { parts, started, made } : null
}

// ---- empty and clicked: what the person was last close to ----

// An entry of the `recent` pref (8.12.9): the five pieces of work the person
// last said something to or focused on.
export interface Recent {
  work: string
  at: Instant
  why: 'said' | 'focus'
}

export interface Suggestion {
  work: WorkRow
  area: AreaRow | null
  // "you said a line at 10:48", "in focus yesterday until 17:40".
  why: string
}

export function recentWhy(r: Recent, now: number): string {
  const t = ms(r.at) ?? now
  const days = daysAgo(t, now)
  const day = days === 0 ? '' : days === 1 ? 'yesterday ' : `${new Date(t).toLocaleDateString(undefined, { weekday: 'long' })} `
  return r.why === 'said' ? `you said a line ${day}at ${clock(t)}` : `in focus ${day}until ${clock(t)}`
}

export function suggestionsOf(recent: readonly Recent[], rows: AreaRows, now: number, filter = '', current: Target | null = null): Suggestion[] {
  const f = filter.trim().toLowerCase()
  const out: Suggestion[] = []
  for (const r of [...recent].sort((a, b) => (a.at < b.at ? 1 : -1))) {
    const work = rows.work.get(r.work)
    if (!work || work.endedAt !== null) continue
    if (current?.to === 'work' && current.work === work.id) continue
    if (out.some((s) => s.work.id === work.id)) continue
    if (f && !workTitle(work).toLowerCase().includes(f)) continue
    out.push({ work, area: rows.area.get(work.areaId) ?? null, why: recentWhy(r, now) })
    if (out.length === 5) break
  }
  return out
}

// The recent list after the person said something to, or focused on, a work.
export function touchRecent(recent: readonly Recent[], work: string, why: Recent['why'], at: Instant): Recent[] {
  return [{ work, at, why }, ...recent.filter((r) => r.work !== work)].slice(0, 5)
}
