// What a person typed and has not sent, kept on the server too (work 215), so it is there on their other
// devices, after a reinstall, and when a send never reached the server. The device stays first: typing never
// waits for the network, and the server is told shortly after typing pauses, and at once when the app is hidden.
//
// Boxes: home's (`new`) and each thread's (`t:<sid>`). A box's draft on the server has a revision; this
// device keeps, per box, the revision and text it last agreed with the server on (`seen`).
//
// The rule for two devices (work 215, "Two devices"):
// - A box takes the server's text only when it holds no typing the server lacks, and has not been typed in
//   for a pause: a box is never changed under the person's fingers.
// - A box with typing the server lacks saves it on the revision it was typed on. When the server's moved on
//   since (another device), the server keeps both texts rather than choose (org/mutations/draft.ts), and
//   that is what the box then shows.
// - Sending clears the box at once here, and on the server only once the message is accepted: until then
//   the server holds the text marked `unsent`. Another device shows such a draft as not sent, never sends
//   it, and drops it once the message is in the thread.

import type { DraftRow } from '@opencomputer/sdk/computer'

/**
 * What this device and the server last agreed a box held. `unsent`: the message this device sent from it, not yet
 * accepted. `elsewhere`: the text is a message (this id) another device sent and this device has not seen arrive;
 * the box says so.
 */
export type Seen = { rev: number; text: string; unsent?: string; elsewhere?: string }

export interface DraftSyncDeps {
  save(box: string, text: string, base: number, unsent: string | null): Promise<{ rev: number; text: string }>
  /** What the box holds now. */
  text(key: string): string
  /** Puts the server's text in a box; not typing. */
  put(key: string, text: string): void
  seen(): Record<string, Seen>
  setSeen(seen: Record<string, Seen>): void
  /** The message (a turn's id, or the session a start creates) is still in this device's queue. */
  sending(id: string): boolean
  /** The message is in its thread: the server accepted it. */
  arrived(box: string, id: string): boolean
  now(): number
  /** How long typing pauses before the box is saved. */
  pauseMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

export interface DraftSync {
  /** The box's text changed here: by typing, or by the app (a refused message put back). */
  typed(key: string): void
  /** A draft row of the feed. */
  row(row: DraftRow): void
  /** A message was sent from the box: `text` it said, `id` its turn (or the session a start creates). */
  sent(key: string, text: string, id: string): void
  /** This device's queue changed: a message sent from a box may have been answered. */
  pendingChanged(): void
  /** Threads changed: a message another device sent may have arrived. */
  threadsChanged(): void
  /** Save every box with typing the server lacks, now: the app is being hidden, or the network is back. */
  flush(): void
  stop(): void
}

export const boxOf = (key: string): string | null => (key === 'new' ? 'new' : key.startsWith('t:cs_') ? key.slice(2) : null)
export const keyOfBox = (box: string): string => (box === 'new' ? 'new' : `t:${box}`)

const RETRY_MS = 15_000

const joined = (...texts: string[]) => texts.filter((t) => t.trim()).join('\n\n')

export function draftSync(d: DraftSyncDeps): DraftSync {
  const pause = d.pauseMs ?? 1200
  const setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  const typedAt = new Map<string, number>()
  const timers = new Map<string, unknown>()
  const remote = new Map<string, DraftRow>()
  const inflight = new Set<string>()
  let stopped = false

  const seenOf = (key: string): Seen => d.seen()[key] ?? { rev: 0, text: '' }
  const setSeen = (key: string, s: Seen) => {
    const all = { ...d.seen() }
    if (s.rev === 0 && !s.text && !s.unsent) delete all[key]
    else all[key] = s
    d.setSeen(all)
  }
  const idle = (key: string) => d.now() - (typedAt.get(key) ?? -Infinity) >= pause
  const later = (key: string, ms = pause) => {
    if (stopped) return
    const t = timers.get(key)
    if (t !== undefined) clearTimer(t)
    timers.set(
      key,
      setTimer(() => {
        timers.delete(key)
        run(key, false)
      }, ms),
    )
  }

  function run(key: string, now: boolean) {
    const box = boxOf(key)
    if (!box || stopped) return
    if (inflight.has(key)) return
    const s = seenOf(key)
    // A message sent from here is still on its way: what the box does waits for its answer.
    if (s.unsent && d.sending(s.unsent)) return
    if (!now && !idle(key)) return later(key, pause - (d.now() - (typedAt.get(key) ?? 0)))
    const local = d.text(key)
    const r = remote.get(key)
    if (r && r.rev > s.rev) {
      remote.delete(key)
      const clean = local === s.text || (s.unsent !== undefined && !local)
      if (clean && r.unsent && d.arrived(box, r.unsent)) {
        // Another device's message, sent and not cleared there: it is in the thread, so not here.
        setSeen(key, { rev: r.rev, text: r.text })
        d.put(key, '')
        return save(key, box, '', r.rev)
      }
      if (clean && !(s.unsent && r.unsent === s.unsent)) {
        setSeen(key, { rev: r.rev, text: r.text, ...(r.unsent && r.text && { elsewhere: r.unsent }) })
        if (local !== r.text) d.put(key, r.text)
        return
      }
    }
    if (local === s.text && !s.unsent) return
    save(key, box, local, s.rev)
  }

  function save(key: string, box: string, local: string, base: number, unsent: string | null = null) {
    inflight.add(key)
    Promise.resolve().then(() => d.save(box, local, base, unsent)).then(
      (got) => {
        inflight.delete(key)
        if (stopped) return
        const now = d.text(key)
        if (unsent) {
          // What was sent is on the server, marked; the box was emptied by the send. Another device's text
          // kept beside it goes back in the box, as it is not what was sent.
          setSeen(key, { rev: got.rev, text: got.text, unsent })
          const rest = got.text === local ? '' : got.text.replace(local, '').trim()
          if (rest) d.put(key, joined(rest, now))
        } else if (now === local) {
          setSeen(key, { rev: got.rev, text: got.text })
          if (got.text !== local) d.put(key, got.text)
        } else if (got.text === local) {
          // Typed on since: what was saved is agreed; the rest goes at the next pause.
          setSeen(key, { rev: got.rev, text: got.text })
        }
        // Else the server kept another device's text beside this one and the box was typed in since: the
        // next save, on the same revision, keeps both again.
        if (d.text(key) !== seenOf(key).text || remote.has(key)) later(key)
      },
      () => {
        inflight.delete(key)
        // Offline, or refused: tried again in a while, and at once when the app is hidden or the network is back.
        later(key, RETRY_MS)
      },
    )
  }

  return {
    typed(key) {
      if (!boxOf(key)) return
      typedAt.set(key, d.now())
      later(key)
    },
    row(row) {
      const key = keyOfBox(row.id)
      if (row.rev <= seenOf(key).rev) return
      remote.set(key, row)
      later(key, idle(key) ? 0 : pause)
    },
    sent(key, text, id) {
      const box = boxOf(key)
      if (!box) return
      const t = timers.get(key)
      if (t !== undefined) clearTimer(t)
      timers.delete(key)
      const s = seenOf(key)
      setSeen(key, { ...s, unsent: id })
      if (inflight.has(key)) {
        // A save of this box is on its way; the marked one follows it.
        const wait = () => (inflight.has(key) ? setTimer(wait, 50) : save(key, box, text, seenOf(key).rev, id))
        return void setTimer(wait, 50)
      }
      save(key, box, text, s.rev, id)
    },
    pendingChanged() {
      for (const [key, s] of Object.entries(d.seen())) if (s.unsent && !d.sending(s.unsent)) later(key)
    },
    threadsChanged() {
      for (const [key, s] of Object.entries(d.seen())) {
        const box = boxOf(key)
        if (!box || !s.elsewhere || inflight.has(key) || !idle(key) || d.text(key) !== s.text || !d.arrived(box, s.elsewhere)) continue
        // It is in the thread now: the box and the server's draft are emptied, as the device that sent it would have.
        setSeen(key, { rev: s.rev, text: s.text })
        d.put(key, '')
        save(key, box, '', s.rev)
      }
    },
    flush() {
      for (const key of new Set([...timers.keys(), ...typedAt.keys(), ...Object.keys(d.seen()), ...remote.keys()])) {
        const t = timers.get(key)
        if (t !== undefined) clearTimer(t)
        timers.delete(key)
        run(key, true)
      }
    },
    stop() {
      stopped = true
      for (const t of timers.values()) clearTimer(t)
      timers.clear()
    },
  }
}
