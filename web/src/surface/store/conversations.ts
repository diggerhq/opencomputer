import type { StoreApi } from 'zustand/vanilla'
import type { Client, Delta, EventsUpdate } from '@opencomputer/sdk/computer'
import { EMPTY_CONVO, type Convo, type State } from './surface-state'
import type { HotPathMeter } from './hot-path'
import { buildTranscript, type OpenBlock } from './transcript'

// The conversations the panes show: each session's events and the text still
// streaming, read while a pane watches it.
export function watchConversations({
  client,
  store,
  onServer,
  meter,
}: {
  client: Client
  store: StoreApi<State>
  // The server holds this session: in the feed, or read by query.
  onServer: (sid: string) => boolean
  // Times what is painted (hot-path.ts).
  meter?: HotPathMeter
}) {
  const get = store.getState
  const set = store.setState

  // A conversation is first drawn once its window makes a viewport of rows
  // (work 139, 7.1): a settled turn folds to a line or two, so the last events
  // of a long turn can be very few rows. Until then the pages before the
  // window are read, at most FILL of them. Only the surface knows how many
  // rows events make, so the rule is here and not in the API.
  const FILL = 3
  const viewport = () => Math.ceil(((globalThis as { innerHeight?: number }).innerHeight ?? 1200) / 40)
  const asked = new Map<string, number>()
  const enough = (sid: string, events: Convo['events'], hasEarlier: boolean) =>
    !hasEarlier || (asked.get(sid) ?? 0) >= FILL || buildTranscript(events).length >= viewport()
  const reading = new Map<string, Promise<void>>()
  // Resolves when the conversation is drawn, or cannot be filled further.
  const fill = (sid: string): Promise<void> => {
    if (get().convos[sid]?.loaded !== false) return Promise.resolve()
    const going = reading.get(sid)
    if (going) return going
    const n = asked.get(sid) ?? 0
    asked.set(sid, n + 1)
    const read = client.earlier(sid).then((page) => {
      reading.delete(sid)
      if (!watching.has(sid)) {
        // Nobody follows a conversation read ahead, so the page comes only
        // this way. One that could not be read is left undrawn, and opening
        // it reads again.
        if (!page) {
          asked.set(sid, n)
          return
        }
        onEvents(sid, page)
      }
      patchConvo(sid, (c) => (c.loaded || !enough(sid, c.events, c.hasEarlier) ? c : { ...c, loaded: true }))
      return fill(sid)
    })
    reading.set(sid, read)
    return read
  }

  const watching = new Map<string, { n: number; started: boolean; stop: () => void }>()
  const patchConvo = (sid: string, fn: (c: Convo) => Convo) => {
    const convos = get().convos
    const next = fn(convos[sid] ?? EMPTY_CONVO)
    if (next !== convos[sid]) set({ convos: { ...convos, [sid]: next } })
  }
  const onEvents = (sid: string, u: EventsUpdate) => {
    patchConvo(sid, (c) => {
      let events = c.events
      if (u.reset) events = u.reset.seq === null ? [] : events.filter((e) => e.seq <= u.reset!.seq!)
      if (u.events.length) {
        const last = events.length ? events[events.length - 1].seq : -1
        if (u.events[0].seq > last) events = [...events, ...u.events]
        else {
          const bySeq = new Map(events.map((e) => [e.seq, e]))
          for (const e of u.events) bySeq.set(e.seq, e)
          events = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
        }
      }
      // The block that was streaming has arrived whole, or its turn is over.
      const closes = u.events.some((e) => e.type === 'message.completed' || e.type.startsWith('turn.'))
      return {
        events,
        hasEarlier: u.hasEarlier,
        loaded: c.loaded || (!reading.has(sid) && enough(sid, events, u.hasEarlier)),
        open: closes || u.reset ? null : c.open,
      }
    })
    meter?.events(u.events)
    void fill(sid)
  }

  // Deltas are applied at most every 50 ms (spec 26.4).
  const buffered = new Map<string, OpenBlock | null>()
  let flush: ReturnType<typeof setTimeout> | null = null
  const onDelta = (sid: string, d: Delta) => {
    if (d.type !== 'message.delta' || typeof d.data.text !== 'string') return
    const blockId = d.data.blockId ?? d.turnId
    const held = buffered.has(sid) ? buffered.get(sid)! : (get().convos[sid]?.open ?? null)
    let text: string
    // A delta that starts mid-block with nothing held is dropped (the block's text comes whole): nothing of it shows.
    let shown = true
    if (d.whole || !held || held.blockId !== blockId) {
      shown = d.offset === 0 || !!d.whole
      text = shown ? d.data.text : ''
    } else if (d.offset === held.text.length) text = held.text + d.data.text
    else if (d.offset < held.text.length) text = held.text.slice(0, d.offset) + d.data.text
    else return
    buffered.set(sid, { blockId, type: d.type, turnId: d.turnId, text })
    if (shown) meter?.delta(sid, d)
    flush ??= setTimeout(() => {
      flush = null
      for (const [id, open] of buffered) {
        // A delta that trails its completed message is dropped.
        const done = get().convos[id]?.events.some(
          (e) => e.type === 'message.completed' && (e.data as { blockId?: string } | null)?.blockId === open?.blockId,
        )
        patchConvo(id, (c) => ({ ...c, open: done ? null : open }))
      }
      buffered.clear()
      meter?.applied()
    }, 50)
  }

  // Ref-counted: a pane watches the session it shows; the last to leave stops
  // the streams, and what was read stays in memory.
  // A session still being created has no log to read yet: its streams start
  // when its row arrives.
  const begin = (sid: string) => {
    const w = watching.get(sid)
    if (!w || w.started || !onServer(sid)) return
    const a = client.events(sid).subscribe((u) => onEvents(sid, u))
    const b = client.deltas(sid).subscribe((d) => onDelta(sid, d))
    w.started = true
    w.stop = () => (a(), b())
  }
  function watch(sid: string): () => void {
    let w = watching.get(sid)
    if (!w) {
      w = { n: 0, started: false, stop: () => {} }
      watching.set(sid, w)
      begin(sid)
    }
    w.n++
    let left = false
    return () => {
      if (left) return
      left = true
      // Let a pane that remounts at once keep its streams.
      setTimeout(() => {
        if (--w.n === 0) {
          w.stop()
          watching.delete(sid)
        }
      }, 1000)
    }
  }

  // Reading ahead (work 139, 7.4): a thread nobody is looking at yet gets its
  // window read into the store, without following, so it opens drawn in its
  // first frame. Opening it tops the window up.
  const ahead = async (sid: string): Promise<void> => {
    if (watching.has(sid) || get().convos[sid] || !onServer(sid)) return
    const u = await client.prefetch(sid)
    if (!u || watching.has(sid) || get().convos[sid]) return
    onEvents(sid, u)
    // The next conversation is read once this one is filled.
    await fill(sid)
  }

  // What the device holds of a conversation, into the store: no request is waited for.
  const recall = async (sid: string): Promise<void> => {
    const u = await client.held(sid)
    if (u && !get().convos[sid]) onEvents(sid, u)
  }

  return { watching, begin, watch, ahead, recall, earlier: (sid: string) => client.earlier(sid) }
}
