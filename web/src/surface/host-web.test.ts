// @vitest-environment happy-dom
// The browser's host: a login that expires while the page is open sends the
// person to log in again, once, whatever request found it.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { PROBE_EVERY_MS, PROBE_WAIT_MS, socketChannel, urlLink, webHost } from './host-web'
import { NOWHERE } from './host'

afterEach(() => vi.unstubAllGlobals())

const host = (signedOut: () => void) =>
  webHost({
    principal: { org: 'o', subject: 'usr_me' },
    api: '/api',
    base: '/computer/work',
    signedOut,
  })

describe('webHost', () => {
  it('sends the person to log in on a 401, once', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 401 }))),
    )
    const signedOut = vi.fn()
    const h = host(signedOut)
    const reply = await h.api.fetch('/feed')
    expect(reply.status).toBe(401)
    await h.api.fetch('/sessions/cs_1/turns', { method: 'POST' })
    expect(signedOut).toHaveBeenCalledOnce()
  })

  it('leaves other replies to the caller', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 402 }))),
    )
    const signedOut = vi.fn()
    const reply = await host(signedOut).api.fetch('/sessions')
    expect(reply.status).toBe(402)
    expect(signedOut).not.toHaveBeenCalled()
  })
})

describe('urlLink', () => {
  it("is this origin's address of a thread or track, without the tab's other parameters", () => {
    const link = urlLink('/computer/work')
    expect(link({ ...NOWHERE, thread: 'cs_1' })).toBe(`${location.origin}/computer/work/t/cs_1`)
    expect(link({ ...NOWHERE, track: 'trk_1', result: 'res_1' })).toBe(`${location.origin}/computer/work/k/trk_1?r=res_1`)
  })
})

class FakeWS {
  static OPEN = 1
  static CONNECTING = 0
  static all: FakeWS[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() {
    FakeWS.all.push(this)
  }
  send(text: string) {
    this.sent.push(text)
  }
  close() {
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
}

describe('socketChannel: a half-open socket is found and closed', () => {
  const channel = () => {
    vi.useFakeTimers()
    FakeWS.all = []
    vi.stubGlobal('WebSocket', FakeWS)
    const ch = socketChannel('wss://edge/live', ['oc.live.v1'])
    const states: string[] = []
    const frames: unknown[] = []
    ch.onState((s) => states.push(s))
    ch.onFrame((f) => frames.push(f))
    const ws = FakeWS.all[0]
    ws.open()
    return { ch, ws, states, frames }
  }
  afterEach(() => vi.useRealTimers())

  it('keeps a socket whose ping is answered, and keeps the pong to itself', () => {
    const { ws, states, frames } = channel()
    vi.advanceTimersByTime(PROBE_EVERY_MS)
    expect(ws.sent).toEqual(['{"t":"ping"}'])
    ws.onmessage?.({ data: '{"t":"pong"}' })
    vi.advanceTimersByTime(PROBE_WAIT_MS)
    expect(states).toEqual(['open'])
    expect(frames).toEqual([])
  })

  it('closes a socket whose ping goes unanswered', () => {
    const { ws, states } = channel()
    vi.advanceTimersByTime(PROBE_EVERY_MS + PROBE_WAIT_MS)
    expect(ws.readyState).toBe(3)
    expect(states).toEqual(['open', 'closed'])
  })

  it('asks at once when the tab is shown', () => {
    const { ws, states } = channel()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(ws.sent).toEqual(['{"t":"ping"}'])
    vi.advanceTimersByTime(PROBE_WAIT_MS)
    expect(states).toEqual(['open', 'closed'])
  })
})
