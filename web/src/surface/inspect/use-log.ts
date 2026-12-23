import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiEvent, Client } from '@opencomputer/sdk/computer'
import type { Host } from '../host'
import { eventsOf } from './reads'

// One thread's log as Inspect holds it: the live tail from the SDK client
// (its last turns, then every event as it lands), pages before it read on
// demand, the text still streaming, and the seqs whose bodies are gone.

// Older events are read this many at a time.
const PAGE = 500

export type Streaming = {
  blockId: string
  turnId: string
  type: string
  text: string
}

export type Log = {
  events: ApiEvent[]
  gaps: ReadonlySet<number>
  streaming: Streaming[]
  // Older events can be read; `loadEarlier` reads the next page back.
  earlier: boolean
  loading: boolean
  error: string | null
  loadEarlier: () => Promise<void>
  // Reads the events of a call, to find where it is.
  findCall: (callId: string) => Promise<number | null>
  // Moves when older events were added at the top (to keep the scroll).
  prepended: number
}

const ENDS = new Set([
  'message.completed',
  'reasoning.completed',
  'turn.completed',
  'turn.failed',
  'turn.cancelled',
])

export function useLog(host: Host, client: Client, sid: string): Log {
  const held = useRef(new Map<number, ApiEvent>())
  const [events, setEvents] = useState<ApiEvent[]>([])
  const [gaps, setGaps] = useState<ReadonlySet<number>>(new Set())
  const [streaming, setStreaming] = useState<Streaming[]>([])
  const [earlier, setEarlier] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [prepended, setPrepended] = useState(0)
  // The cursor of the next page back; null before the first page is read.
  const back = useRef<string | number | null>(null)
  const busy = useRef(false)
  const gone = useRef(false)

  const publish = useCallback(() => {
    const all = [...held.current.values()].sort((a, b) => a.seq - b.seq)
    setEvents(all)
    // Below the first event held there is more, until a page back says there is not.
    if (back.current === null) setEarlier((all[0]?.seq ?? 1) > 1)
  }, [])

  useEffect(() => {
    gone.current = false
    held.current = new Map()
    back.current = null
    const stop = client.events(sid, { tailTurns: 20 }).subscribe((u) => {
      if (u.reset)
        for (const s of [...held.current.keys()])
          if (u.reset.seq === null || s > u.reset.seq) held.current.delete(s)
      for (const e of u.events) held.current.set(e.seq, e)
      const ended = new Set(
        u.events
          .filter((e) => ENDS.has(e.type) && e.turnId)
          .map((e) => e.turnId),
      )
      if (ended.size) setStreaming((s) => s.filter((b) => !ended.has(b.turnId)))
      publish()
    })
    const stopDeltas = client.deltas(sid).subscribe((d) => {
      const blockId = d.data.blockId
      const text = d.data.text
      if (blockId === undefined || typeof text !== 'string') return
      setStreaming((s) => {
        const at = s.findIndex((b) => b.blockId === blockId)
        const was = at < 0 ? '' : s[at].text
        const next = {
          blockId,
          turnId: d.turnId,
          type: d.type,
          text: d.whole ? text : was.slice(0, d.offset) + text,
        }
        return at < 0 ? [...s, next] : s.map((b, i) => (i === at ? next : b))
      })
    })
    return () => {
      gone.current = true
      stop()
      stopDeltas()
    }
  }, [client, sid, publish])

  const addPage = useCallback(
    (page: { events: ApiEvent[]; gaps?: { seq: number }[] }) => {
      for (const e of page.events)
        if (!held.current.has(e.seq)) held.current.set(e.seq, e)
      if (page.gaps?.length)
        setGaps((g) => new Set([...g, ...page.gaps!.map((x) => x.seq)]))
    },
    [],
  )

  const loadEarlier = useCallback(async () => {
    if (busy.current) return
    const first = [...held.current.keys()].reduce(
      (a, b) => Math.min(a, b),
      Infinity,
    )
    const before =
      back.current ?? (Number.isFinite(first) ? first : Number.MAX_SAFE_INTEGER)
    busy.current = true
    setLoading(true)
    try {
      const page = await eventsOf(host, sid, { before, limit: PAGE })
      if (gone.current) return
      addPage(page)
      back.current = page.hasMore && page.earlier ? page.earlier : 0
      setEarlier(page.hasMore)
      setPrepended((n) => n + 1)
      publish()
      setError(null)
    } catch (e) {
      if (!gone.current) setError(e instanceof Error ? e.message : String(e))
    } finally {
      busy.current = false
      if (!gone.current) setLoading(false)
    }
  }, [host, sid, addPage, publish])

  const findCall = useCallback(
    async (callId: string) => {
      const page = await eventsOf(host, sid, { callId, limit: PAGE })
      if (gone.current) return null
      return page.events.reduce<number | null>(
        (a, e) => (a === null ? e.seq : Math.min(a, e.seq)),
        null,
      )
    },
    [host, sid],
  )

  return {
    events,
    gaps,
    streaming,
    earlier,
    loading,
    error,
    loadEarlier,
    findCall,
    prepended,
  }
}
