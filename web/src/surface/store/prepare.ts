// While the person types a new thread's first message, the API is told once in
// a while, so the thread's workspace can be made from repositories fetched
// before the send and not after it (work 184): `POST /prepare`, which says who
// types and nothing of what. And what came before a send, for the hot path's
// times: how long the message was typed, and how long before the send its
// workspace was asked for.
//
// Nothing waits on it and no failure shows: a thread started without it makes
// its workspace as before.

// The computer keeps what it fetched for 60 s: asked again before that runs out while the person still types.
export const PREPARE_EVERY_MS = 45_000
// A composer is cleared just before its message is sent: its typing still counts for the send within this.
const CLEARED_MS = 1000
// A draft left for longer than this says nothing of how long typing takes.
const TYPED_MAX_MS = 60 * 60_000

export interface BeforeSend {
  // The message's first character → the send.
  typingMs?: number
  // The last `POST /prepare` → the send, and that request's round trip.
  prepareLeadMs?: number
  prepareMs?: number
}

export function preparing(d: { now(): number; ask(): Promise<{ ok: boolean }> }) {
  // By draft key: when its text began, and when it was cleared.
  const typed = new Map<string, { from: number; cleared?: number }>()
  let asked: { at: number; ms?: number } | null = null

  return {
    // The person is writing a new thread's message, or put a file on it.
    ask() {
      const at = d.now()
      if (asked && at - asked.at < PREPARE_EVERY_MS) return
      const mine: { at: number; ms?: number } = (asked = { at })
      d.ask().then(
        (r) => {
          if (r.ok) mine.ms = d.now() - at
        },
        () => {},
      )
    },
    // A composer's text went from `was` to `text`.
    typed(key: string, was: string, text: string) {
      if (text) {
        if (!was) typed.set(key, { from: d.now() })
      } else {
        const t = typed.get(key)
        if (t) t.cleared ??= d.now()
      }
    },
    // A message is sent from one of `keys`: what came before it. `starts`: it starts a thread.
    before(keys: string[], starts: boolean): BeforeSend {
      const now = d.now()
      const out: BeforeSend = {}
      let from: number | undefined
      for (const key of keys) {
        const t = typed.get(key)
        if (!t || t.cleared === undefined) continue
        typed.delete(key)
        if (now - t.cleared < CLEARED_MS && now - t.from < TYPED_MAX_MS) from = Math.max(from ?? 0, t.from)
      }
      if (from !== undefined) out.typingMs = now - from
      if (starts && asked && now - asked.at < TYPED_MAX_MS) {
        out.prepareLeadMs = now - asked.at
        if (asked.ms !== undefined) out.prepareMs = asked.ms
      }
      return out
    },
  }
}
