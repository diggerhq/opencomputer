import { useEffect, useState, useSyncExternalStore } from 'react'
import { asksForKey } from './live'

// The one voice call of this window (design 035). It outlives the page it was started from: CallHost runs
// it, the thread's side column shows it (CallView), and elsewhere a bar in the list does (CallBar).

export type Phase = 'key' | 'connecting' | 'live' | 'ended' | 'failed'
export interface Line {
  who: 'you' | 'voice' | 'tool'
  text: string
  done?: boolean
}
export interface Call {
  sid: string
  phase: Phase
  why: string | null
  lines: Line[]
  speaking: boolean
  level: number
  muted: boolean
  /** When it went live, for its clock. */
  started: number
  /** Whether the thread is working. */
  working: boolean
}
/** What the host does for a view's buttons. */
export interface Controls {
  setMuted: (m: boolean) => void
  end: () => void
}

let call: Call | null = null
let controls: Controls | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export const callStore = {
  get: () => call,
  subscribe: (l: () => void) => {
    listeners.add(l)
    return () => {
      listeners.delete(l)
    }
  },
  /** Starts a call with a thread, ending one with another. */
  start(sid: string, phase: Phase) {
    if (call?.sid === sid) return
    controls?.end()
    call = {
      sid,
      phase,
      why: null,
      lines: [],
      speaking: false,
      level: 0,
      muted: false,
      started: Date.now(),
      working: false,
    }
    emit()
  },
  patch(sid: string, p: Partial<Call> | ((c: Call) => Partial<Call>)) {
    if (call?.sid !== sid) return
    call = { ...call, ...(typeof p === 'function' ? p(call) : p) }
    emit()
  },
  /** Ends the call and takes it off every page. */
  close() {
    controls?.end()
    controls = null
    call = null
    emit()
  },
  setControls(c: Controls | null) {
    controls = c
  },
  controls: () => controls,
}

export const useCall = (): Call | null =>
  useSyncExternalStore(callStore.subscribe, callStore.get)

export const clockOf = (started: number, now: number) => {
  const secs = Math.max(0, Math.floor((now - started) / 1000))
  return `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
}

export const statusOf = (c: Call) =>
  c.phase === 'connecting'
    ? 'Connecting…'
    : c.phase === 'failed'
      ? (c.why ?? 'The call failed.')
      : c.phase === 'ended'
        ? 'Call ended'
        : c.speaking
          ? 'Speaking'
          : c.muted
            ? 'Muted'
            : 'Listening'

/** Starts a call with a thread; one with another thread ends. */
export const startCall = (sid: string) =>
  callStore.start(sid, asksForKey() ? 'key' : 'connecting')

/** The time, each second while `on`: for a clock. */
export function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [on])
  return now
}
