// What a person typed, kept on the server too (work 215): persistence, where a mistake loses their words.
// Two devices against a server that keeps drafts as org/mutations/draft.ts does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DraftRow } from '@opencomputer/sdk/computer'
import { draftSync, type Seen } from './draft-sync'

type Box = { rev: number; text: string; unsent: string | null }

function server() {
  const boxes = new Map<string, Box>()
  const devices: { row(r: DraftRow): void }[] = []
  let offline = false
  const merge = (have: Box | undefined, text: string, base: number) => {
    if (!have || have.rev === base || !have.text) return text
    if (!text) return have.text
    if (text.includes(have.text)) return text
    if (have.text.includes(text)) return have.text
    return `${have.text}\n\n${text}`
  }
  return {
    boxes,
    devices,
    set offline(v: boolean) {
      offline = v
    },
    async save(box: string, text: string, base: number, unsent: string | null) {
      await Promise.resolve()
      if (offline) throw new Error('offline')
      const have = boxes.get(box)
      const next = merge(have, text, base)
      const mark = next === text ? unsent : null
      if (have && have.text === next && have.unsent === mark) return { rev: have.rev, text: next }
      const row = { rev: (have?.rev ?? 0) + 1, text: next, unsent: mark }
      boxes.set(box, row)
      const feed: DraftRow = { kind: 'draft', id: box, version: row.rev, member: 'me', box, text: next, rev: row.rev, unsent: mark, at: '' }
      queueMicrotask(() => devices.forEach((d) => d.row(feed)))
      return { rev: row.rev, text: next }
    },
  }
}

function device(srv: ReturnType<typeof server>, kept: Record<string, Seen> = {}) {
  const drafts: Record<string, string> = {}
  let seen = kept
  const pending = new Set<string>()
  const arrived = new Set<string>()
  const sync = draftSync({
    save: (box, text, base, unsent) => srv.save(box, text, base, unsent),
    text: (k) => drafts[k] ?? '',
    put: (k, t) => void (drafts[k] = t),
    seen: () => seen,
    setSeen: (s) => void (seen = s),
    sending: (id) => pending.has(id),
    arrived: (_box, id) => arrived.has(id),
    now: () => Date.now(),
  })
  srv.devices.push(sync)
  return {
    drafts,
    seen: () => seen,
    pending,
    arrived,
    sync,
    type(key: string, text: string) {
      drafts[key] = text
      sync.typed(key)
    },
    send(key: string, id: string) {
      const text = drafts[key] ?? ''
      drafts[key] = ''
      sync.typed(key)
      pending.add(id)
      sync.sent(key, text, id)
    },
    accept(id: string) {
      pending.delete(id)
      sync.pendingChanged()
    },
  }
}

const pause = () => vi.advanceTimersByTimeAsync(1300)

describe('drafts kept on the server', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('is saved once typing pauses, and shows on another device', async () => {
    const srv = server()
    const a = device(srv)
    const b = device(srv)
    a.type('t:cs_1', 'half a tho')
    await vi.advanceTimersByTimeAsync(500)
    expect(srv.boxes.get('cs_1')).toBeUndefined()
    a.type('t:cs_1', 'half a thought')
    await pause()
    expect(srv.boxes.get('cs_1')?.text).toBe('half a thought')
    await pause()
    expect(b.drafts['t:cs_1']).toBe('half a thought')
  })

  it('reaches a device with nothing kept: a reinstall, or cleared storage', async () => {
    const srv = server()
    const a = device(srv)
    a.type('new', 'start a thread about the bill')
    await pause()
    const fresh = device(srv)
    // Its first feed frame brings the row.
    fresh.sync.row({ kind: 'draft', id: 'new', version: 1, member: 'me', box: 'new', text: 'start a thread about the bill', rev: 1, unsent: null, at: '' })
    await pause()
    expect(fresh.drafts.new).toBe('start a thread about the bill')
  })

  it('never changes a box being typed in, and keeps both texts', async () => {
    const srv = server()
    const a = device(srv)
    const b = device(srv)
    a.type('t:cs_1', 'from the laptop')
    await vi.advanceTimersByTimeAsync(600)
    b.type('t:cs_1', 'from the phone')
    // a's text is saved while b is typing: b's box is left as it is.
    await vi.advanceTimersByTimeAsync(700)
    expect(srv.boxes.get('cs_1')?.text).toBe('from the laptop')
    b.type('t:cs_1', 'from the phone, more')
    await vi.advanceTimersByTimeAsync(200)
    expect(b.drafts['t:cs_1']).toBe('from the phone, more')
    await pause()
    await pause()
    expect(srv.boxes.get('cs_1')?.text).toBe('from the laptop\n\nfrom the phone, more')
    expect(a.drafts['t:cs_1']).toBe('from the laptop\n\nfrom the phone, more')
    expect(b.drafts['t:cs_1']).toBe('from the laptop\n\nfrom the phone, more')
  })

  it('a sent message is kept marked unsent until accepted, then cleared everywhere', async () => {
    const srv = server()
    const a = device(srv)
    const b = device(srv)
    a.type('t:cs_1', 'deploy it')
    await pause()
    await pause()
    a.send('t:cs_1', 'tn_1')
    await pause()
    expect(srv.boxes.get('cs_1')).toMatchObject({ text: 'deploy it', unsent: 'tn_1' })
    // The other device shows it, and never sends it.
    expect(b.drafts['t:cs_1']).toBe('deploy it')
    a.accept('tn_1')
    await pause()
    await pause()
    expect(srv.boxes.get('cs_1')).toMatchObject({ text: '', unsent: null })
    expect(b.drafts['t:cs_1']).toBe('')
    expect(a.drafts['t:cs_1']).toBe('')
  })

  it('a send that fails keeps the words on the server', async () => {
    const srv = server()
    const a = device(srv)
    a.type('new', 'build a thing')
    await pause()
    a.send('new', 'cs_9')
    await pause()
    // Refused: the app puts the words back in the box, the queue lets go.
    a.drafts.new = 'build a thing'
    a.sync.typed('new')
    a.accept('cs_9')
    await pause()
    expect(srv.boxes.get('new')).toMatchObject({ text: 'build a thing', unsent: null })
  })

  it('a send that never reached the server: the words were saved before it', async () => {
    const srv = server()
    const a = device(srv)
    a.type('new', 'build a thing')
    await pause()
    srv.offline = true
    a.send('new', 'cs_9')
    await pause()
    // The device is lost with the message still queued: the server has the words, from typing.
    expect(srv.boxes.get('new')?.text).toBe('build a thing')
  })

  it('a device back from offline does not bring back what was sent', async () => {
    const srv = server()
    const a = device(srv)
    a.type('t:cs_1', 'ship it')
    await pause()
    // b was asleep with the old text, as it last agreed with the server.
    const b = device(srv, { 't:cs_1': { rev: 1, text: 'ship it' } })
    b.drafts['t:cs_1'] = 'ship it'
    srv.devices.splice(srv.devices.indexOf(b.sync), 1)
    a.send('t:cs_1', 'tn_1')
    await pause()
    a.accept('tn_1')
    await pause()
    expect(srv.boxes.get('cs_1')?.text).toBe('')
    // Back: it saves nothing it has not typed, and takes the server's empty box.
    b.sync.flush()
    await pause()
    expect(srv.boxes.get('cs_1')?.text).toBe('')
    b.sync.row({ kind: 'draft', id: 'cs_1', version: 3, member: 'me', box: 'cs_1', text: '', rev: 3, unsent: null, at: '' })
    await pause()
    expect(b.drafts['t:cs_1']).toBe('')
  })

  it("another device's message that is in its thread is not put back in a box", async () => {
    const srv = server()
    const b = device(srv)
    b.arrived.add('tn_1')
    b.sync.row({ kind: 'draft', id: 'cs_1', version: 2, member: 'me', box: 'cs_1', text: 'deploy it', rev: 2, unsent: 'tn_1', at: '' })
    await pause()
    expect(b.drafts['t:cs_1'] ?? '').toBe('')
    expect(srv.boxes.get('cs_1')?.text ?? '').toBe('')
  })

  it("another device's message shown as not arrived goes once it arrives", async () => {
    const srv = server()
    const b = device(srv)
    b.sync.row({ kind: 'draft', id: 'cs_1', version: 2, member: 'me', box: 'cs_1', text: 'deploy it', rev: 2, unsent: 'tn_1', at: '' })
    srv.boxes.set('cs_1', { rev: 2, text: 'deploy it', unsent: 'tn_1' })
    await pause()
    expect(b.drafts['t:cs_1']).toBe('deploy it')
    expect(b.seen()['t:cs_1']?.elsewhere).toBe('tn_1')
    b.arrived.add('tn_1')
    b.sync.threadsChanged()
    await pause()
    expect(b.drafts['t:cs_1']).toBe('')
    expect(srv.boxes.get('cs_1')?.text).toBe('')
  })

  it('a save that failed is tried again when the app is hidden', async () => {
    const srv = server()
    const a = device(srv)
    srv.offline = true
    a.type('new', 'offline words')
    await pause()
    srv.offline = false
    a.sync.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(srv.boxes.get('new')?.text).toBe('offline words')
  })
})
