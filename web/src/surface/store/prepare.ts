// What happens before a send (work 184), and what the hot path's times say of it.
//
// `preparer`: while the person types a new thread's first message, the API is
// told once in a while (`POST /prepare`, which says who types and nothing of
// what), so a sleeping computer is woken and the thread's workspace can be made
// from repositories fetched before the send and not after it. Nothing waits on
// it and no failure shows: a thread started without it starts as before.
//
// `typingMeter`: how long each message was typed.

// The computer keeps what it fetched for 60 s: asked again before that runs out while the person still types.
export const PREPARE_EVERY_MS = 45_000
// What came longer than this before a send says nothing of the send.
const BEFORE_MAX_MS = 60 * 60_000

// The computer as `/prepare` found it: `waking` was asleep until this request.
export type ComputerAhead = 'up' | 'waking' | 'asleep' | 'not_set_up'

export interface Prepared {
  // The last `POST /prepare` → the send, and that request's round trip.
  prepareLeadMs?: number
  prepareMs?: number
  // Whether the typing woke the computer; unset when no request was answered.
  prepareWoke?: boolean
}

// `ask` resolves to the computer's state, or null when the request was refused.
export function preparer(d: { now(): number; ask(): Promise<ComputerAhead | null> }) {
  let last: { at: number; ms?: number } | null = null
  // Since the last thread was started: when a request was answered, and when one woke the computer.
  let answeredAt: number | undefined
  let wokeAt: number | undefined
  const recent = (at: number | undefined) => at !== undefined && d.now() - at < BEFORE_MAX_MS

  return {
    // The person is writing a new thread's message, or put a file on it.
    ask() {
      const at = d.now()
      if (last && at - last.at < PREPARE_EVERY_MS) return
      const mine: { at: number; ms?: number } = (last = { at })
      d.ask().then(
        (computer) => {
          if (!computer) return
          mine.ms = d.now() - at
          answeredAt = at
          if (computer === 'waking') wokeAt = at
        },
        () => {},
      )
    },
    // A thread is started now: what was prepared for it.
    started(): Prepared {
      const out: Prepared = {}
      if (last && recent(last.at)) {
        out.prepareLeadMs = d.now() - last.at
        if (last.ms !== undefined) out.prepareMs = last.ms
      }
      if (recent(answeredAt)) out.prepareWoke = recent(wokeAt)
      answeredAt = wokeAt = undefined
      return out
    },
  }
}

export function typingMeter(d: { now(): number }) {
  // By draft key: when its text began.
  const began = new Map<string, number>()
  return {
    // A composer's text went from `was` to `text`.
    changed(key: string, was: string, text: string) {
      if (!text) began.delete(key)
      else if (!was) began.set(key, d.now())
    },
    // The composer's message is sent now: its first character → here.
    sent(key: string): number | undefined {
      const from = began.get(key)
      began.delete(key)
      const ms = from === undefined ? undefined : d.now() - from
      return ms !== undefined && ms < BEFORE_MAX_MS ? ms : undefined
    },
  }
}
