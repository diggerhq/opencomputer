// @vitest-environment happy-dom
// The browser's host: a login that expires while the page is open sends the
// person to log in again, once, whatever request found it.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { urlLink, urlLocation, webHost } from './host-web'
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
  it("is this origin's address of a thread, at a place in it, without the tab's other parameters", () => {
    const link = urlLink('/computer/work')
    expect(link({ ...NOWHERE, thread: 'cs_1' })).toBe(`${location.origin}/computer/work/t/cs_1`)
    expect(link({ ...NOWHERE, thread: 'cs_1', at: 12, call: 'call_1' })).toBe(`${location.origin}/computer/work/t/cs_1?at=12&call=call_1`)
    expect(link({ ...NOWHERE, thread: 'cs_1', result: 'res_1' })).toBe(`${location.origin}/computer/work/t/cs_1?r=res_1`)
  })

  it('names a passage by its words, and only at a place', () => {
    const at = { ...NOWHERE, thread: 'cs_1', at: 12, q: 'quit it & open it again…now' }
    const url = urlLink('/computer/work')(at)
    history.replaceState(null, '', url)
    expect(urlLocation('/computer/work').get()).toEqual(at)
    expect(urlLink('/computer/work')({ ...NOWHERE, thread: 'cs_1', q: 'x' })).toBe(`${location.origin}/computer/work/t/cs_1`)
    history.replaceState(null, '', '/computer/work/t/cs_1?q=x')
    expect(urlLocation('/computer/work').get()).toEqual({ ...NOWHERE, thread: 'cs_1' })
  })

  it('reads a place in a thread from the address', () => {
    history.replaceState(null, '', '/computer/work/t/cs_1?at=7&call=call_9')
    expect(urlLocation('/computer/work').get()).toEqual({ ...NOWHERE, thread: 'cs_1', at: 7, call: 'call_9' })
    history.replaceState(null, '', '/computer/work/k/trk_1')
    expect(urlLocation('/computer/work').get()).toEqual({ ...NOWHERE, track: 'trk_1' })
  })
})

describe('back', () => {
  it('is the browser history while a page of the app is behind this one, and false on the first', () => {
    history.replaceState(null, '', '/computer/work/t/cs_1')
    const back = vi.spyOn(history, 'back').mockImplementation(() => {})
    const at = urlLocation('/computer/work')
    expect(at.back!()).toBe(false)
    at.set({ ...NOWHERE, thread: 'cs_1', pane: 'side' })
    expect(location.search).toBe('?pane=side')
    expect(at.back!()).toBe(true)
    expect(back).toHaveBeenCalledOnce()
    back.mockRestore()
  })

  it('still knows how far in it is after a place was replaced', () => {
    history.replaceState(null, '', '/computer/work/t/cs_1')
    const at = urlLocation('/computer/work')
    at.set({ ...NOWHERE, thread: 'cs_2' })
    at.set({ ...NOWHERE, thread: 'cs_3' }, { replace: true })
    expect(history.state).toEqual({ oc: 1 })
  })
})
