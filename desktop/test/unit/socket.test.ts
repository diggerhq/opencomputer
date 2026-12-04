import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LiveSocket, PROBE_EVERY_MS, PROBE_WAIT_MS } from '../../src/main/socket'

class FakeWS {
  static all: FakeWS[] = []
  sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeWS.all.push(this)
  }
  send(text: string) {
    this.sent.push(text)
  }
  close() {
    this.closed = true
  }
  hear(text: string) {
    this.onmessage?.({ data: text })
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

describe('the socket: a half-open one is found and reconnected', () => {
  let states: string[]
  let frames: unknown[]
  let socket: LiveSocket
  beforeEach(async () => {
    vi.useFakeTimers()
    FakeWS.all = []
    states = []
    frames = []
    socket = new LiveSocket({
      url: 'wss://edge/live',
      token: async () => 't',
      invalidate: () => {},
      renewIn: () => null,
      onFrame: (f) => frames.push(f),
      onState: (s) => states.push(s),
      WebSocket: FakeWS as unknown as typeof WebSocket,
      delay: () => 1_000,
    })
    socket.start()
    await flush()
    FakeWS.all[0].onopen?.()
  })
  afterEach(() => {
    socket.stop()
    vi.useRealTimers()
  })

  it('pings a quiet socket and keeps it while the edge answers', async () => {
    const ws = FakeWS.all[0]
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS)
    expect(ws.sent).toEqual(['{"t":"ping"}'])
    ws.hear('{"t":"pong"}')
    await vi.advanceTimersByTimeAsync(PROBE_WAIT_MS)
    expect(ws.closed).toBe(false)
    expect(frames).toEqual([]) // the probe's pong is the socket's, not a window's
  })

  it('does not ping a socket that is hearing frames', async () => {
    const ws = FakeWS.all[0]
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS - 1)
    ws.hear('{"t":"feed","from":"a","to":"b"}')
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS - 1)
    expect(ws.sent).toEqual([])
  })

  it('drops an unanswered socket and connects again', async () => {
    const ws = FakeWS.all[0]
    await vi.advanceTimersByTimeAsync(PROBE_EVERY_MS + PROBE_WAIT_MS)
    expect(ws.closed).toBe(true)
    expect(states).toEqual(['open', 'closed'])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(FakeWS.all).toHaveLength(2)
  })

  it('asks an open socket at once when the machine wakes', async () => {
    const ws = FakeWS.all[0]
    socket.kick()
    expect(ws.sent).toEqual(['{"t":"ping"}'])
    await vi.advanceTimersByTimeAsync(PROBE_WAIT_MS)
    expect(ws.closed).toBe(true)
  })
})
