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

// Work 171 §3.3, item 12 (025 §8.12.5): opening is a step in the tab's
// history; a moved selection takes the place of the step it moved from.
describe('urlLocation', () => {
  it('pushes a place gone to, and replaces one the selection moved to', () => {
    const at = urlLocation('/computer/work')
    history.replaceState(null, '', '/computer/work/t/cs_1?fake=1')
    const push = vi.spyOn(history, 'pushState')
    const replace = vi.spyOn(history, 'replaceState')
    at.set({ ...NOWHERE, thread: 'cs_2' }, { replace: true })
    expect(replace).toHaveBeenCalledOnce()
    expect(push).not.toHaveBeenCalled()
    expect(location.pathname + location.search).toBe('/computer/work/t/cs_2?fake=1')
    expect(at.get()).toEqual({ ...NOWHERE, thread: 'cs_2' })
    at.set({ ...NOWHERE, track: 'trk_1' })
    expect(push).toHaveBeenCalledOnce()
    expect(location.pathname).toBe('/computer/work/k/trk_1')
    // Where the person already is adds nothing, either way.
    at.set({ ...NOWHERE, track: 'trk_1' })
    at.set({ ...NOWHERE, track: 'trk_1' }, { replace: true })
    expect(push).toHaveBeenCalledOnce()
    expect(replace).toHaveBeenCalledOnce()
    push.mockRestore()
    replace.mockRestore()
  })
})

describe('urlLink', () => {
  it("is this origin's address of a thread or track, without the tab's other parameters", () => {
    const link = urlLink('/computer/work')
    expect(link({ ...NOWHERE, thread: 'cs_1' })).toBe(`${location.origin}/computer/work/t/cs_1`)
    expect(link({ ...NOWHERE, track: 'trk_1', result: 'res_1' })).toBe(`${location.origin}/computer/work/k/trk_1?r=res_1`)
  })
})
