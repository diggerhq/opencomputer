// @vitest-environment node
// What home's box starts: a thread, unless a bot was chosen for what is written in it. One started by
// accident would stay in the list and be told every message as its standing work.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeedFrame, Row } from '@opencomputer/sdk/computer'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'

const calls: string[] = []
const sent: string[] = []
let feedRows: Row[] = []
// How many times the conversation cannot be reached before it can.
let unreachable = 0
// The server's refusal of a conversation, while set.
let refusal: string | null = null
// While set, the server's answer about a conversation waits for it.
let hang: Promise<void> | null = null
let attached = 0
let push: (rows: Row[]) => void = () => {}
const frame = (rows: Row[], to: string, from: string | null = null): FeedFrame => ({ protocol: 1, org: 'o', subject: 'usr_me', from, to, more: false, rows, gone: [], version: 1 })
const signal = <T>(v: T) => ({ get: () => v, subscribe: () => () => {} })

vi.mock('@opencomputer/sdk/computer', async (actual) => ({
  ...(await actual<typeof import('@opencomputer/sdk/computer')>()),
  createClient: () => ({
    ready: Promise.resolve(),
    status: signal('online'),
    pending: () => signal([]),
    attachments: () => signal([]),
    failures: { subscribe: () => () => {} },
    feed: () => ({
      subscribe: (cb: (f: FeedFrame) => void) => {
        if (feedRows.length) cb(frame(feedRows, '1'))
        let n = 1
        push = (rows) => cb(frame(rows, String(n + 1), String(n++)))
        return () => {}
      },
    }),
    read: () => Promise.resolve({ rows: [] }),
    bots: {
      create: () => (calls.push('bot'), Promise.resolve({ id: 'bot_new' })),
      conversations: {
        open: async (bot: string) => {
          calls.push(`conversation ${bot}`)
          await hang
          if (refusal) throw new Refused('refused', refusal)
          if (unreachable-- > 0) throw new Error('offline')
          return { sessionId: 'cs_mine' }
        },
      },
    },
    mutate: () => ({ op: Promise.resolve(null), settled: Promise.resolve() }),
    interrupt: (sid: string) => (
      calls.push(`stop ${sid}`),
      { settled: Promise.resolve() }
    ),
    settings: (sid: string) => (
      calls.push(`settings ${sid}`),
      { settled: Promise.resolve() }
    ),
    send: (sid: string, text: string) => (
      calls.push(`send ${sid}`),
      sent.push(text),
      { turnId: 'tn_1', settled: Promise.resolve() }
    ),
    attach: (sid: string) => (
      calls.push(`attach ${sid}`),
      { id: `at_${++attached}` }
    ),
    removeAttachment: () => Promise.resolve(),
    events: () => ({ subscribe: () => () => {} }),
    held: () => Promise.resolve(null),
    prefetch: () => Promise.resolve(),
    deltas: () => ({ subscribe: () => () => {} }),
    close: () => {},
  }),
}))

const { createSurface } = await import('./surface-store')
const { startWith } = await import('../ui/start-thread')
const { memoryStorage, Refused } = await import('@opencomputer/sdk/computer')
const { talkOf } = await import('./views')
const { sideOf } = await import('../ui/side-of')
const { doneAsk, deleteAsk } = await import('../ui/thread-acts')
const { stepOf } = await import('../ui/keys')

let close = () => {}
afterEach(() => {
  calls.length = 0
  sent.length = 0
  refusal = null
  hang = null
  attached = 0
  feedRows = []
  unreachable = 0
  close()
  vi.unstubAllGlobals()
})

function open(at: string | null = null, more: { kept?: { v: string | null }; reload?: () => void } = {}) {
  let moved: (loc: Location) => void = () => {}
  const host = {
    platform: 'web',
    principal: { kind: 'member', subject: 'usr_me', org: 'o' },
    api: { fetch: () => Promise.reject(new Error('stubbed')) },
    connect: () => ({}),
    notify: () => {},
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: { get: () => ({ ...NOWHERE, thread: at }), set: () => {}, onChange: (cb: typeof moved) => ((moved = cb), () => {}) },
    ...(more.reload && { build: { newer: () => Promise.resolve(true), reload: more.reload } }),
  } as unknown as Host
  const kept = more.kept && { get: () => more.kept!.v, set: (v: string) => void (more.kept!.v = v) }
  const s = createSurface({ host, storage: memoryStorage(), kept, visible: () => true, focused: () => true, wake: () => () => {} })
  close = () => s.close()
  return { s, back: () => moved({ ...NOWHERE, thread: 'cs_1' }) }
}

describe('what home starts', () => {
  it('is a bot once chosen, in the box or from the list', () => {
    const { s } = open()
    s.setScope(null, true)
    expect(s.get().startBot).toBe(true)
    s.setScope(null)
    expect(s.get().startBot).toBe(false)
    s.setScope('cs_1')
    s.openStart(true)
    expect(s.get()).toMatchObject({ startBot: true, scope: null })
    s.setScope('cs_1')
    expect(s.get().startBot).toBe(false)
  })

  const ways: [string, (o: ReturnType<typeof open>) => void][] = [
    ['New', ({ s }) => s.openStart()],
    ['a thread opened', ({ s }) => s.openThread('cs_1')],
    ["the browser's back", ({ back }) => back()],
  ]
  for (const [name, way] of ways)
    it(`stays a bot through ${name} while something is written, and is a thread again when nothing is`, () => {
      const o = open()
      o.s.openStart(true)
      o.s.setDraft('new', 'Look after our releases')
      way(o)
      expect(o.s.get().startBot).toBe(true)
      o.s.setDraft('new', ' ')
      way(o)
      expect(o.s.get().startBot).toBe(false)
    })

  it('is a thread once an example takes the place of the text, and stays a bot when it is added to what the person wrote', () => {
    const { s } = open()
    vi.stubGlobal('document', { querySelector: () => null }) // no box is drawn here to focus
    const ours = ['Every morning: ', 'Every Monday: ']
    s.openStart(true)
    startWith(s, ours[0], ours, (change) => change())
    expect(s.get().startBot).toBe(false)
    s.setScope(null, true)
    startWith(s, ours[1], ours, (change) => change())
    expect(s.get()).toMatchObject({ startBot: false, drafts: { new: ours[1] } })
    s.setScope(null, true)
    s.setDraft('new', 'Look after our releases')
    startWith(s, ours[0], ours, (change) => change())
    expect(s.get().startBot).toBe(true)
  })

  it('is a thread again after a bot was started', async () => {
    const { s } = open()
    s.openStart(true)
    s.setDraft('new', 'Look after our releases')
    expect(s.get().startBot).toBe(true)
    await s.startBot('Look after our releases')
    // The bot is made, then the person's conversation with it, and what they wrote goes there (design 028 4.1).
    expect(calls).toEqual(['bot', 'conversation bot_new', 'send cs_mine'])
    expect(s.get().startBot).toBe(false)
  })
})

const row = (id: string, more: object) =>
  ({
    kind: 'session',
    id,
    version: 1,
    title: 'Releases',
    status: 'idle',
    lastSeq: 0,
    lastAgentSeq: 0,
    asks: [],
    inbox: [],
    owner: { kind: 'member', id: 'usr_me', name: 'Me' },
    origin: {},
    settings: {},
    parentSession: null,
    position: 1,
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    earlierAt: null,
    doneAt: null,
    ...more,
  }) as unknown as Row
const rows = [
  row('cs_bot', { bot: true }),
  row('cs_talk', { parentSession: 'cs_bot', conversation: 'user:usr_me' }),
  row('cs_plain', {}),
]

const bot = rows[0]

describe('a bot that was made and whose conversation could not be reached', () => {
  it('keeps the words in its own box, and a second try makes no second bot', async () => {
    const { s } = open()
    unreachable = 1
    s.openStart(true)
    s.setDraft('new', 'Look after our releases')
    await s.startBot('Look after our releases')
    expect(calls).toEqual(['bot', 'conversation bot_new'])
    expect(s.get()).toMatchObject({ loc: { thread: 'bot_new' }, startBot: false, drafts: { 't:bot_new': 'Look after our releases' } })
    expect(s.get().drafts.new).toBeUndefined()
    // Sent again from the bot's page: the conversation is asked for again, and the words go there, never to the bot itself.
    s.send('bot_new', 'Look after our releases', { draftKey: 't:bot_new' })
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([
      'bot',
      'conversation bot_new',
      'conversation bot_new',
      'send cs_mine',
    ])
    expect(s.get().drafts['t:bot_new']).toBeFalsy()
  })
})

describe("the first message to a bot, while the writer's conversation with it is being made", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('goes once however often Enter is pressed, and leaves neither box holding it', async () => {
    feedRows = [bot]
    const { s } = open('cs_bot')
    await tick()
    s.setDraft('t:cs_bot', 'Hello')
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    await tick()
    expect(sent).toEqual(['Hello'])
    expect(
      [s.get().drafts['t:cs_bot'], s.get().drafts['t:cs_mine']].filter(Boolean),
    ).toEqual([])
  })

  it("is the one home sent when Enter is pressed again on the new bot's page, and what was typed there since stays to send", async () => {
    const { s } = open()
    s.setDraft('new', 'Look after our releases')
    const started = s.startBot('Look after our releases')
    await Promise.resolve()
    await Promise.resolve()
    expect(s.get().loc.thread).toBe('bot_new')
    s.setDraft('t:bot_new', 'And the changelog')
    s.send('bot_new', 'And the changelog', { draftKey: 't:bot_new' })
    await started
    await tick()
    expect(sent).toEqual(['Look after our releases'])
    expect(s.get().drafts['t:bot_new']).toBe('And the changelog')
  })

  it("says the server's reason when it refuses, keeps the words, and asks again on the next send", async () => {
    feedRows = [bot]
    const { s } = open('cs_bot')
    await tick()
    refusal = 'bot_ended'
    s.setDraft('t:cs_bot', 'Hello')
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    await tick()
    expect(s.get().toasts.map((t) => t.text)).toEqual([
      'Not sent: the bot has ended',
    ])
    expect(s.get().drafts['t:cs_bot']).toBe('Hello')
    // Opened again since: the refusal is not remembered against the next send.
    refusal = null
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    await tick()
    expect(sent).toEqual(['Hello'])
  })
})

describe("a first message to a bot that waits for the writer's conversation when the page is reloaded", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))
  const drafts = (kept: { v: string | null }) => (JSON.parse(kept.v ?? '{}') as { drafts?: Record<string, string> }).drafts

  it("is kept, and is in the box of the bot's page when it loads again, unsent", async () => {
    const kept = { v: null as string | null }
    feedRows = [bot]
    hang = new Promise(() => {})
    const { s } = open('cs_bot', { kept })
    await tick()
    s.setDraft('t:cs_bot', 'Hello')
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    expect(drafts(kept)).toEqual({ 'first:cs_bot': 'Hello' })
    // The page goes; the server's answer never reaches it.
    s.close()
    // It loads again: the conversation was made meanwhile, and the words are in its box.
    hang = null
    feedRows = rows
    const again = open('cs_bot', { kept })
    await tick()
    expect(again.s.get().drafts).toEqual({ 't:cs_talk': 'Hello' })
    expect(sent).toEqual([])
  })

  it('holds back the reload for a newer build until the message has gone', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null })
    feedRows = [bot, rows[2]]
    let answer = () => {}
    let reloads = 0
    const { s } = open('cs_bot', { reload: () => reloads++ })
    await tick()
    expect(s.get().stale).toBe(true)
    hang = new Promise((r) => (answer = r))
    s.send('cs_bot', 'Hello', { draftKey: 't:cs_bot' })
    s.openThread('cs_plain')
    expect(reloads).toBe(0)
    answer()
    await tick()
    expect(sent).toEqual(['Hello'])
    s.openThread('cs_bot')
    expect(reloads).toBe(1)
  })
})

describe("what the bot's box holds when the writer's conversation arrives", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('goes on in the box of the conversation, words and files', async () => {
    feedRows = [bot]
    unreachable = 1
    const { s } = open('cs_bot')
    await tick()
    s.setDraft('t:cs_bot', 'Hello')
    s.attach('t:cs_bot', [new Blob(['x'])])
    expect(s.get().draftAttachments).toEqual({ 't:cs_bot': ['at_1'] })
    // The conversation comes by the feed, not by asking.
    push([rows[1]])
    await tick()
    expect(s.get().drafts).toEqual({ 't:cs_talk': 'Hello' })
    expect(s.get().draftAttachments).toEqual({ 't:cs_talk': ['at_2'] })
    expect(calls.filter((c) => c.startsWith('attach'))).toEqual(['attach cs_bot', 'attach cs_talk'])
  })
})

describe('a bot that refused the reader a conversation', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('is not asked again while it is as it was, and is asked once its row changes', async () => {
    feedRows = [bot, rows[2]]
    refusal = 'bot_ended'
    const { s } = open('cs_bot')
    await tick()
    s.openThread('cs_plain')
    s.openThread('cs_bot')
    await tick()
    expect(calls).toEqual(['conversation cs_bot'])
    push([{ ...bot, version: 2 } as Row])
    await tick()
    expect(calls).toEqual(['conversation cs_bot', 'conversation cs_bot'])
  })
})

const pull = (id: string, sessionId: string) =>
  ({ kind: 'result', id, version: 1, sessionId, type: 'pr', ref: `https://github.com/o/r/pull/${id}`, title: id, state: 'open', meta: null, pull: { checks: 'success', head: 'abc' } }) as unknown as Row
const theirs = row('cs_theirs', { parentSession: 'cs_bot', conversation: 'user:usr_other', owner: { kind: 'member', id: 'usr_other', name: 'Other' } })

describe("a bot's page, beside the chat", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))
  const side = async (more: Row[]) => {
    feedRows = [...rows, theirs, ...more]
    const { s } = open('cs_bot')
    await tick()
    return { s, side: sideOf(s.get().rows, s.thread('cs_bot')!, null, 'usr_me') }
  }

  it("lists what the reader's conversation made as the bot's, and nothing another member's made", async () => {
    const { side: of } = await side([pull('res_mine', 'cs_talk'), pull('res_theirs', 'cs_theirs')])
    expect(of?.made.map((m) => [m.result.id, m.from])).toEqual([['res_mine', null]])
  })

  it('has threads only when one that is no conversation is under the bot', async () => {
    expect((await side([])).side?.under).toBe(false)
    close()
    expect((await side([row('cs_work', { parentSession: 'cs_bot' })])).side?.under).toBe(true)
  })

  it('asks nothing of Done for conversations alone, and names only the threads when there are some', async () => {
    const alone = await side([])
    expect(doneAsk(alone.s, alone.s.thread('cs_bot')!)).toBeNull()
    expect(deleteAsk(alone.s, alone.s.thread('cs_bot')!).alt).toBeUndefined()
    close()
    const { s } = await side([row('cs_work', { title: 'Changelog', parentSession: 'cs_bot' })])
    expect(doneAsk(s, s.thread('cs_bot')!)).toMatchObject({ title: 'Mark "Releases" done, with 1 under it?', description: expect.stringMatching(/^Changelog is closed with it\./) as unknown })
  })
})

describe("the step ⌘⇧M takes on a bot's page", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it("is the reader's conversation's, never the bot's own: none before there is a conversation or over the bot's own turns", async () => {
    feedRows = [...rows, pull('res_bot', 'cs_bot'), pull('res_mine', 'cs_talk')]
    const { s } = open('cs_bot')
    await tick()
    expect(stepOf(s)).toMatchObject({ kind: 'merge', pull: { id: 'res_mine' } })
    s.openOwn()
    expect(stepOf(s)).toBeNull()
    close()
    feedRows = [bot, pull('res_bot', 'cs_bot')]
    refusal = 'writers_only'
    const none = open('cs_bot')
    await tick()
    expect(stepOf(none.s)).toBeNull()
  })
})

describe("a bot's model and effort", () => {
  it("are set on the bot, also when asked of the reader's conversation with it, which the server refuses", async () => {
    feedRows = rows
    const { s } = open('cs_bot')
    await new Promise((r) => setTimeout(r, 0))
    s.setSettings('cs_talk', { model: 'm' })
    s.setSettings('cs_plain', { model: 'm' })
    expect(calls.filter((c) => c.startsWith('settings'))).toEqual([
      'settings cs_bot',
      'settings cs_plain',
    ])
  })
})

describe("the thread a bot's page talks to", () => {
  it("is the reader's conversation with it: find looks there, and the bot's own turns only while those are shown", async () => {
    feedRows = rows
    const { s } = open('cs_bot')
    await new Promise((r) => setTimeout(r, 0))
    expect(talkOf(s.get())).toBe('cs_talk')
    s.openFind('notes')
    expect(s.get().find).toMatchObject({ sid: 'cs_talk', q: 'notes' })
    s.openOwn()
    expect(talkOf(s.get())).toBe('cs_bot')
    s.openFind()
    expect(s.get().find?.sid).toBe('cs_bot')
  })

  it('is the thread itself on any other page', async () => {
    feedRows = rows
    const { s } = open('cs_plain')
    await new Promise((r) => setTimeout(r, 0))
    expect(talkOf(s.get())).toBe('cs_plain')
  })
})
