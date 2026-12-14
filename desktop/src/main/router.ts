// The one socket's fan-out (spec sections 24.1, 42.3). Each window says what
// it watches (`subs`); this decides which windows a pushed frame goes to, and
// which of a window's frames reach the socket. It reads `t`, `stream` and
// `session` and nothing else: cursors are the page's.
//
// A window's connection starts at its `hello` and ends when the socket closes.
// The socket has gaps a page cannot see in time (it reconnects on its own
// clock, and hears `open` and `closed` an IPC hop late), so the gaps are kept
// here: a connection started while the socket is closed is held, and goes out
// when it opens. What a window sends outside a connection is left over from
// its last one, and is dropped.
import type { Frame } from '../shared/bridge'

const MAX_PINGS = 64
/** The most frames held for one window: beyond it the window is told to start over. */
export const MAX_HELD = 1024

export class Router<W> {
  private subs = new Map<W, Set<string>>()
  /** Windows that sent `hello` on the socket that is open now. */
  private greeted = new Set<W>()
  /** While the socket is closed: each window's `hello` and what it sent after it, in order. */
  private held = new Map<W, Frame[]>()
  private open = false
  private ready: Frame | null = null
  /** The window of each clock ping out, by its id: its pong goes only there (design 022, 8.2). */
  private pings = new Map<number, W>()

  setSubs(w: W, streams: string[]): void {
    this.subs.set(w, new Set(streams))
  }

  remove(w: W): string[] {
    const streams = [...(this.subs.get(w) ?? [])]
    this.subs.delete(w)
    this.greeted.delete(w)
    this.held.delete(w)
    for (const [id, p] of this.pings) if (p === w) this.pings.delete(id)
    return streams.filter((s) => !this.watched(s))
  }

  /** The socket opened: the frames held for each window, to go through `outgoing` in this order. */
  opened(): [W, Frame][] {
    this.open = true
    const frames = [...this.held].flatMap(([w, held]) => held.map((frame): [W, Frame] => [w, frame]))
    this.held.clear()
    return frames
  }

  /** The socket closed: the next `hello` of each window starts over. */
  closed(): void {
    this.open = false
    this.greeted.clear()
    this.ready = null
    this.pings.clear()
  }

  private watched(stream: string, except?: W): boolean {
    for (const [w, set] of this.subs) if (w !== except && set.has(stream)) return true
    return false
  }

  /**
   * A frame from a window. `forward`: send it on the socket. `reply`: answer
   * the window with this frame instead (a second window's `hello` gets the
   * `ready` the first one was given, since the socket says hello once).
   * `restart`: too much is held for the window, so tell it its connection
   * closed; it starts over with a `hello`.
   */
  outgoing(w: W, frame: Frame): { forward: boolean; reply?: Frame; restart?: boolean } {
    if (!this.open) {
      if (frame.t === 'hello') this.held.set(w, [frame])
      else {
        const held = this.held.get(w)
        if (held && held.length >= MAX_HELD) {
          this.held.delete(w)
          return { forward: false, restart: true }
        }
        held?.push(frame)
      }
      return { forward: false }
    }
    if (frame.t === 'hello') {
      const first = this.greeted.size === 0
      this.greeted.add(w)
      if (first) return { forward: true }
      return this.ready ? { forward: false, reply: this.ready } : { forward: false }
    }
    if (!this.greeted.has(w)) return { forward: false }
    if (frame.t === 'ping' && typeof frame.clock === 'number') {
      // A ping the socket dropped is never answered: the oldest goes, so a lost one cannot pile up.
      if (this.pings.size >= MAX_PINGS) this.pings.delete(this.pings.keys().next().value!)
      this.pings.set(frame.clock, w)
      return { forward: true }
    }
    if (frame.t === 'sub' && typeof frame.stream === 'string') {
      const set = this.subs.get(w) ?? new Set<string>()
      set.add(frame.stream)
      this.subs.set(w, set)
      return { forward: true }
    }
    if (frame.t === 'unsub' && typeof frame.stream === 'string') {
      this.subs.get(w)?.delete(frame.stream)
      // Another window still watches it: the socket stays subscribed.
      return { forward: !this.watched(frame.stream, w) }
    }
    return { forward: true }
  }

  /** The windows a frame from the socket goes to. */
  incoming(frame: Frame): W[] {
    if (frame.t === 'ready') this.ready = frame
    if (frame.t === 'pong' && typeof frame.clock === 'number') {
      const w = this.pings.get(frame.clock)
      this.pings.delete(frame.clock)
      return w === undefined ? [] : [w]
    }
    const stream = streamOf(frame)
    if (stream === null) return [...new Set([...this.greeted, ...this.subs.keys()])]
    const to: W[] = []
    for (const [w, set] of this.subs) if (set.has(stream)) to.push(w)
    return to
  }
}

function streamOf(frame: Frame): string | null {
  if (frame.t === 'feed') return 'feed'
  if (frame.t === 'events' && typeof frame.session === 'string') return `events:${frame.session}`
  if (frame.t === 'delta' && typeof frame.session === 'string') return `deltas:${frame.session}`
  if (typeof frame.stream === 'string') return frame.stream
  return null
}
