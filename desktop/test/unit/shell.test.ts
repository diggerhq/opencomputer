import { describe, expect, test } from 'vitest'
import { Router } from '../../src/main/router'

describe('the router: one socket for every window', () => {

  test('a connection started while the socket is closed is held, and goes out when it opens', () => {
    const r = new Router<string>()
    // The page reconnects on its own clock: here, before the socket is back.
    expect(r.outgoing('a', { t: 'hello' })).toEqual({ forward: false })
    expect(r.outgoing('a', { t: 'sub', stream: 'feed' })).toEqual({ forward: false })
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_1' })).toEqual({ forward: false })
    const held = r.opened()
    expect(held).toEqual([
      ['a', { t: 'hello' }],
      ['a', { t: 'sub', stream: 'feed' }],
      ['a', { t: 'sub', stream: 'events:cs_1' }],
    ])
    expect(held.map(([w, f]) => r.outgoing(w, f).forward)).toEqual([true, true, true])
    expect(r.incoming({ t: 'events', session: 'cs_1' })).toEqual(['a'])
    // Sent once: nothing is left for the next time it opens.
    r.closed()
    expect(r.opened()).toEqual([])
  })
})
