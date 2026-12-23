import { generateKeyPairSync, sign, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { chooseBundle, verifyBundle } from '../../src/main/bundle'
import { parseDeepLink } from '../../src/main/deeplink'
import { MAX_HELD, Router } from '../../src/main/router'
import { mayProxy } from '../../src/main/scheme'
import { LiveSocket, PROBE_MS, reconnectDelay } from '../../src/main/socket'

describe('deep links: a closed set, ids by format, never text or a code', () => {
  test.each([
    ['opencomputer://thread/cs_0123456789ABCDEF', { threadId: 'cs_0123456789ABCDEF' }],
    ['opencomputer://thread/cs_0123456789ABCDEF?ask=ak_0123456789AB', { threadId: 'cs_0123456789ABCDEF', askId: 'ak_0123456789AB' }],
    ['opencomputer://track/trk_0123456789ABCDEF', { trackId: 'trk_0123456789ABCDEF' }],
    ['opencomputer://new', { new: true }],
  ])('%s', (link, target) => expect(parseDeepLink(link)).toEqual(target))

  test.each([
    'opencomputer://callback?code=abc',
    'opencomputer://new?text=rm%20-rf',
    'opencomputer://thread/cs_short',
    'opencomputer://thread/cs_0123456789ABCDEF/extra',
    'opencomputer://thread/cs_0123456789ABCDEF?ask=nope',
    'opencomputer://thread/cs_0123456789ABCDEF?ask=ak_0123456789AB&text=hi',
    'opencomputer://thread/../../etc',
    'https://thread/cs_0123456789ABCDEF',
    'not a url',
  ])('refused: %s', (link) => expect(parseDeepLink(link)).toBeNull())
})

describe('the router: one socket for every window', () => {
  const opened = () => {
    const r = new Router<string>()
    r.opened()
    return r
  }

  test('the second hello is answered from the first ready, and frames go to the windows that watch', () => {
    const r = opened()
    expect(r.outgoing('a', { t: 'hello' })).toEqual({ forward: true })
    expect(r.incoming({ t: 'ready', connectionId: 'c' })).toEqual(['a'])
    expect(r.outgoing('b', { t: 'hello' })).toEqual({ forward: false, reply: { t: 'ready', connectionId: 'c' } })

    r.outgoing('a', { t: 'sub', stream: 'feed' })
    r.outgoing('a', { t: 'sub', stream: 'events:cs_1' })
    r.outgoing('b', { t: 'sub', stream: 'events:cs_1' })
    expect(r.incoming({ t: 'feed', rows: [] })).toEqual(['a'])
    expect(r.incoming({ t: 'events', session: 'cs_1' })).toEqual(['a', 'b'])
    expect(r.incoming({ t: 'delta', session: 'cs_1' })).toEqual([])
    expect(r.incoming({ t: 'behind', stream: 'feed' })).toEqual(['a'])

    // One window leaves a stream another still watches: the socket stays subscribed.
    expect(r.outgoing('a', { t: 'unsub', stream: 'events:cs_1' }).forward).toBe(false)
    expect(r.outgoing('b', { t: 'unsub', stream: 'events:cs_1' }).forward).toBe(true)
  })

  test('a closed window leaves behind the streams nobody else watches; a closed socket starts hello over', () => {
    const r = opened()
    r.outgoing('a', { t: 'hello' })
    r.setSubs('a', ['feed', 'events:cs_1'])
    r.setSubs('b', ['feed'])
    expect(r.remove('a')).toEqual(['events:cs_1'])
    r.closed()
    r.opened()
    expect(r.outgoing('b', { t: 'hello' })).toEqual({ forward: true })
  })

  test('a clock pong goes only to the window whose ping it answers, by its id (design 022, 8.2)', () => {
    const r = opened()
    r.outgoing('a', { t: 'hello' })
    r.outgoing('b', { t: 'hello' })
    expect(r.outgoing('a', { t: 'ping', clock: 11 })).toEqual({ forward: true })
    r.outgoing('b', { t: 'ping', clock: 22 })
    r.outgoing('c', { t: 'ping', clock: 33 }) // from a window that never said hello: dropped, and takes nobody's pong
    r.remove('b')
    expect(r.incoming({ t: 'pong', now: 1, clock: 22 })).toEqual([]) // b's: b is gone
    expect(r.incoming({ t: 'pong', now: 2, clock: 11 })).toEqual(['a'])
    expect(r.incoming({ t: 'pong', now: 3, clock: 11 })).toEqual([]) // answered already
    expect(r.incoming({ t: 'pong' })).toEqual(['a']) // a bare ping's pong goes to every window, as any frame with no stream
    r.outgoing('a', { t: 'ping', clock: 44 })
    r.closed()
    expect(r.incoming({ t: 'pong', now: 5, clock: 44 })).toEqual([])
  })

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

  test('what a window sends outside a connection is left over from its last one, and is dropped', () => {
    const r = opened()
    r.outgoing('a', { t: 'hello' })
    r.closed()
    // The page has not heard `closed` yet: these are its old connection's.
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_1' })).toEqual({ forward: false })
    expect(r.opened()).toEqual([])
    // Nor do they go out on the new socket ahead of the window's hello.
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_2' })).toEqual({ forward: false })
    expect(r.outgoing('a', { t: 'hello' })).toEqual({ forward: true })
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_2' })).toEqual({ forward: true })
  })

  test('a held connection: a new hello starts it over, a closed window ends it, and too much restarts it', () => {
    const r = new Router<string>()
    r.outgoing('a', { t: 'hello' })
    r.outgoing('a', { t: 'sub', stream: 'events:cs_1' })
    r.outgoing('a', { t: 'hello' })
    r.outgoing('b', { t: 'hello' })
    r.remove('b')
    expect(r.opened()).toEqual([['a', { t: 'hello' }]])

    r.closed()
    r.outgoing('a', { t: 'hello' })
    for (let i = 1; i < MAX_HELD; i++) expect(r.outgoing('a', { t: 'sub', stream: `events:cs_${i}` })).toEqual({ forward: false })
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_more' })).toEqual({ forward: false, restart: true })
    // Told `closed`, the page says hello again.
    expect(r.outgoing('a', { t: 'sub', stream: 'events:cs_late' })).toEqual({ forward: false })
    r.outgoing('a', { t: 'hello' })
    expect(r.opened()).toEqual([['a', { t: 'hello' }]])
  })
})

describe('the API proxy gate (section 24.2)', () => {
  const req = (h: Record<string, string>) => new Request('https://x/api/y', { headers: h })
  test('a fetch from the app itself, and nothing else', () => {
    expect(mayProxy(req({ origin: 'oc://app', 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'empty' }))).toBe(true)
    expect(mayProxy(req({ origin: 'https://evil.example' }))).toBe(false)
    expect(mayProxy(req({ referer: 'https://evil.example/' }))).toBe(false)
    expect(mayProxy(req({ 'sec-fetch-site': 'cross-site' }))).toBe(false)
    expect(mayProxy(req({ 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'image' }))).toBe(false)
    expect(mayProxy(req({ 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'document' }))).toBe(false)
  })
})

describe('a fetched UI bundle is used only if it verifies', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  function bundle(root: string, name: string, version: number, o: { tamper?: boolean; key?: typeof privateKey } = {}) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    const manifest = Buffer.from(JSON.stringify({ version, files: { 'index.html': sha('<html>') } }))
    writeFileSync(join(dir, 'index.html'), o.tamper ? '<html><script>' : '<html>')
    writeFileSync(join(dir, 'manifest.json'), manifest)
    writeFileSync(join(dir, 'manifest.sig'), sign(null, manifest, o.key ?? privateKey))
    writeFileSync(join(root, 'state.json'), JSON.stringify({ last: 0, current: name }))
    return dir
  }
  const root = () => mkdtempSync(join(tmpdir(), 'oc-ui-'))

  test('signed, hashes match, newer than the built-in: used', () => {
    const r = root()
    const dir = bundle(r, 'v5', 5)
    expect(chooseBundle(r, '/builtin', 3, pem)).toEqual({ dir, version: 5, fetched: true })
  })
  test('a changed file, another key, no key, or an older version: the built-in', () => {
    const builtin = { dir: '/builtin', version: 3, fetched: false }
    let r = root()
    bundle(r, 'v5', 5, { tamper: true })
    expect(chooseBundle(r, '/builtin', 3, pem)).toEqual(builtin)
    r = root()
    bundle(r, 'v5', 5, { key: generateKeyPairSync('ed25519').privateKey })
    expect(chooseBundle(r, '/builtin', 3, pem)).toEqual(builtin)
    r = root()
    bundle(r, 'v5', 5)
    expect(chooseBundle(r, '/builtin', 3, '')).toEqual(builtin)
    r = root()
    bundle(r, 'v2', 2)
    expect(chooseBundle(r, '/builtin', 3, pem)).toEqual(builtin)
  })
  test('never lower than the last one used', () => {
    const r = root()
    bundle(r, 'v5', 5)
    chooseBundle(r, '/builtin', 0, pem)
    const dir = bundle(r, 'v4', 4)
    writeFileSync(join(r, 'state.json'), JSON.stringify({ last: 5, current: 'v4' }))
    expect(verifyBundle(dir, pem, 0)?.version).toBe(4)
    expect(chooseBundle(r, '/builtin', 0, pem).fetched).toBe(false)
  })
})

test('reconnect: 1 to 5 s at random, doubling to 60 s', () => {
  expect(reconnectDelay(0, 0)).toBe(1000)
  expect(reconnectDelay(0, 1)).toBe(5000)
  expect(reconnectDelay(2, 0.5)).toBe(12000)
  expect(reconnectDelay(10, 0.5)).toBe(60000)
})

describe('the socket after a sleep', () => {
  class FakeSocket {
    static made: FakeSocket[] = []
    sent: string[] = []
    onopen: (() => void) | null = null
    onmessage: ((e: { data: unknown }) => void) | null = null
    onclose: ((e: { code: number }) => void) | null = null
    onerror: (() => void) | null = null
    constructor() {
      FakeSocket.made.push(this)
    }
    send(text: string) {
      this.sent.push(text)
    }
    close() {}
  }

  async function open() {
    vi.useFakeTimers()
    FakeSocket.made = []
    const states: string[] = []
    const socket = new LiveSocket({
      url: 'wss://edge.test/live',
      token: () => Promise.resolve('t'),
      invalidate: () => {},
      renewIn: () => null,
      onFrame: () => {},
      onState: (s) => states.push(s),
      WebSocket: FakeSocket as unknown as typeof WebSocket,
      delay: () => 1000,
    })
    socket.start()
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.made[0].onopen!()
    return { socket, states }
  }

  test('an open socket that answers the ping is kept', async () => {
    const { socket, states } = await open()
    socket.kick()
    socket.kick()
    expect(FakeSocket.made[0].sent).toEqual(['{"t":"ping"}'])
    FakeSocket.made[0].onmessage!({ data: '{"t":"pong"}' })
    await vi.advanceTimersByTimeAsync(PROBE_MS * 2)
    expect(states).toEqual(['open'])
    expect(FakeSocket.made.length).toBe(1)
    socket.stop()
    vi.useRealTimers()
  })

  test('one that died unheard is replaced', async () => {
    const { socket, states } = await open()
    socket.kick()
    await vi.advanceTimersByTimeAsync(PROBE_MS)
    expect(states).toEqual(['open', 'closed'])
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeSocket.made.length).toBe(2)
    FakeSocket.made[1].onopen!()
    expect(states).toEqual(['open', 'closed', 'open'])
    socket.stop()
    vi.useRealTimers()
  })
})
