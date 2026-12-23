// @vitest-environment node
// The product's journeys (design 026, section 6) at the level of the store: an action is called and the derived views are read. The server is
// the managed-agents Worker run locally (services/managed-agents/test/fixtures/
// stack.ts); the test is the computer and the agent, making the calls the
// runner's work tools make (computer/src/runner/work-tools.ts).

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { makeId, memoryStorage, type Failure } from '@opencomputer/sdk/computer'
import {
  startStack,
  type Stack,
} from '../../../../services/managed-agents/test/fixtures/stack'
import type { Host, Location } from '../host'
import { NOWHERE } from '../host'
import { createSurface } from './surface-store'
import { buildTranscript } from './transcript'
import type { Mark, ThreadView } from './views'

vi.setConfig({ testTimeout: 30_000 })

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))
type Note = Parameters<Host['notify']>[0]

let stack: Stack
let orgs = 0
beforeAll(async () => {
  stack = await startStack()
}, 60_000)
afterAll(() => stack?.close())

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

async function until(what: () => unknown, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end)
      throw new Error(`timed out waiting for ${String(what)}`)
    await sleep(10)
  }
}

// A surface over the stack, in this process: nothing of a browser.
async function open() {
  const org = `org_j${++orgs}${Math.random().toString(36).slice(2, 8)}`
  const me = await stack.member(org, 'ada')
  const computer = await stack.host(org)
  const net = me.net()
  const notes: Note[] = []
  let loc: Location = NOWHERE
  const host: Host = {
    platform: 'web',
    principal: { org, subject: me.principal.subject },
    api: { fetch: (path, init) => net.fetch(path, init) },
    connect: () => net.connect(),
    notify: (n) => void notes.push(n),
    badge: () => {},
    openExternal: () => {},
    onOpen: () => {},
    location: {
      get: () => loc,
      set: (l) => void (loc = l),
      onChange: () => () => {},
    },
  }
  const s = createSurface({
    host,
    storage: memoryStorage(),
    visible: () => true,
  })
  const failures: Failure[] = []
  const stop = s.client.failures.subscribe((f) => void failures.push(f))
  closers.push(() => (stop(), s.close()))
  await until(() => s.get().ready && s.get().synced)

  const wait = (what: () => unknown) => until(what)
  // A top-level thread in the open list.
  const loose = (sid: string): ThreadView | undefined =>
    [...s.list().loose, ...s.list().things].find((t) => t.id === sid)
  // Nobody is waiting on anybody, and nothing of ours is unconfirmed.
  const settled = (sid: string) => {
    const t = s.thread(sid)
    return (
      !!t &&
      t.session.status === 'idle' &&
      t.session.lastAgentSeq > 0 &&
      !s.get().pending.length
    )
  }
  // Every mark a thread shows from here on.
  const marks = (sid: string) => {
    const seen = new Set<Mark>()
    const note = () => {
      const t = s.thread(sid)
      if (t) seen.add(t.mark)
    }
    note()
    closers.push(s.store.subscribe(note))
    return seen
  }
  // The messages of a conversation, as the pane would list them.
  const transcript = (sid: string) =>
    buildTranscript(s.get().convos[sid]?.events ?? [])

  // ---- the agent: a call of one of its tools, as session `sid`
  async function agent<T = unknown>(
    sid: string,
    method: string,
    path: string,
    body: unknown = {},
  ): Promise<T> {
    const a = await stack.agent(org, sid)
    const r = await a.fetch(path, {
      method,
      body: JSON.stringify(body),
      headers: { 'idempotency-key': `idem_${makeId('op').slice(3)}` },
    })
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`)
    return (r.status === 204 ? null : await r.json()) as T
  }
  // The agent's turn: it waits for the next message, does `act`, says `text` and ends.
  async function turn(
    sid: string,
    text: string,
    act?: (input: string) => Promise<unknown>,
  ): Promise<void> {
    const t = await computer.turn(sid)
    await act?.(t.input)
    computer.say(sid, text)
    computer.end(sid)
  }

  return {
    org,
    me,
    net,
    computer,
    s,
    notes,
    failures,
    wait,
    loose,
    settled,
    marks,
    transcript,
    agent,
    turn,
  }
}

const text = (
  items: ReturnType<typeof buildTranscript>,
  kind: 'user' | 'agent',
) => items.flatMap((i) => (i.kind === kind ? [i.text] : []))

describe('journeys', () => {
  it('J1 first use: a row under Loose at once, the agent names it, the transcript has both sides', async () => {
    const { s, wait, loose, settled, transcript, computer, turn } = await open()
    expect(s.list()).toMatchObject({ things: [], loose: [], earlier: [], done: [] })

    const sid = s.start('What does the handler do? Keep it short', { open: true })
    // Before the server has heard of it.
    expect(s.list().loose.map((t) => t.id)).toEqual([sid])
    expect(loose(sid)!.title).toBe('What does the handler do? Keep it short')
    expect(s.get().loc.thread).toBe(sid)
    const stop = s.watch(sid)

    await turn(sid, 'It parses the request and calls the store.')
    computer.name(sid, 'What does the handler do? Keep it short', 'What the handler does')
    await wait(() => settled(sid) && loose(sid)?.title === 'What the handler does')
    expect(s.list().loose.map((t) => t.id)).toEqual([sid])
    expect(s.list().things).toEqual([])

    await wait(() => text(transcript(sid), 'agent').length)
    expect(text(transcript(sid), 'user')).toEqual(['What does the handler do? Keep it short'])
    expect(text(transcript(sid), 'agent')).toEqual(['It parses the request and calls the store.'])
    stop()
  })

  it('J2 a quick question: quiet and bold until read', async () => {
    const { s, wait, loose, settled, turn } = await open()
    const sid = s.start('Why is the build slow', { open: false })
    expect(s.get().loc.thread).toBeNull()
    await turn(sid, 'The cache is cold on every run.')
    await wait(() => settled(sid))
    // Answered, not proposed as done: no mark, bold, nothing on home.
    expect(loose(sid)).toMatchObject({ mark: null, unread: true, proposals: [] })
    expect(s.home().needsYou).toEqual([])

    s.openThread(sid)
    await wait(() => loose(sid)?.unread === false && !s.get().pending.length)
  })

  it('J3 a thread asks: a dot on its row, a row on home, announced once; answering clears it', async () => {
    const { s, wait, settled, marks, notes, computer } = await open()
    const sid = s.start('Restart the service, you have my permission to try', { open: false })
    expect(s.list().needsYou).toBe(0)
    await computer.turn(sid)
    const askId = computer.ask(sid, {
      kind: 'approval',
      approval: {
        toolName: 'Bash',
        title: 'Restart the service',
        command: 'systemctl restart api',
        input: { command: 'systemctl restart api' },
      },
    })
    await wait(() => s.thread(sid)?.mark === 'needs')
    expect(s.thread(sid)!.ask).toMatchObject({ id: askId, kind: 'approval' })
    expect(s.list().needsYou).toBe(1)
    // Home's row opens the conversation at the ask.
    expect(s.home().needsYou).toMatchObject([{ kind: 'ask', id: askId, threadId: sid, atCall: askId }])
    // Nobody was taken anywhere.
    expect(s.get().loc.thread).toBeNull()
    expect(notes.map((n) => n.threadId)).toEqual([sid])
    expect(notes[0]).toMatchObject({ askId, choices: [{ id: 'allow' }, { id: 'deny' }] })

    const seen = marks(sid)
    s.answer(sid, askId, { decision: 'allow' })
    // At once, and the dot does not come back while the server catches up.
    expect(s.thread(sid)!.mark).toBe('working')
    seen.clear()
    await wait(() => !s.thread(sid)!.ask && !s.get().pending.length)
    computer.say(sid, 'Restarted.')
    computer.end(sid)
    await wait(() => settled(sid))
    expect(s.thread(sid)!.mark).toBeNull()
    expect(s.list().needsYou).toBe(0)
    expect([...seen]).not.toContain('needs')
    expect(notes).toHaveLength(1)
  })

  it('J4 a finished thread: a ring and a suggestion on home; Done, Undo, and a reply returns it to working', async () => {
    const { s, wait, loose, settled, marks, agent, turn } = await open()
    const sid = s.start('Open a PR for the slow query', { open: false })
    const pr = makeId('res')
    await turn(sid, 'The PR is up.', async () => {
      await agent(sid, 'PUT', `/work/results/${pr}`, {
        sid,
        kind: 'pr',
        ref: 'https://github.com/acme/app/pull/7',
        title: 'Index the slow query',
      })
      await agent(sid, 'POST', '/work/proposals', {
        proposalId: makeId('prp'),
        kind: 'done',
        target: sid,
        what: 'Opened the PR',
      })
    })
    await wait(() => settled(sid) && loose(sid)?.mark === 'finished')
    const t = loose(sid)!
    expect(t.unread).toBe(true)
    expect(t.results.map((r) => r.type)).toEqual(['pr'])
    expect(t.finish?.type).toBe('done')
    expect(s.home().suggested.length + s.home().needsYou.length).toBeGreaterThan(0)

    s.openThread(sid)
    await wait(() => loose(sid)?.unread === false && !s.get().pending.length)
    // A look is not acceptance: it is still finished, not done.
    expect(loose(sid)).toMatchObject({ done: false, mark: 'finished' })

    s.done(sid)
    // At once: out of the open list, and the person is home.
    expect(loose(sid)).toBeUndefined()
    expect(s.get().loc.thread).toBeNull()
    expect(s.get().toasts.slice(-1)[0]).toMatchObject({ text: 'Marked done' })
    await wait(() => !s.get().pending.length)
    expect(s.list().done.map((x) => x.id)).toEqual([sid])

    expect(s.undoLast()).toBe(true)
    await wait(() => loose(sid) && !s.get().pending.length)
    expect(loose(sid)).toMatchObject({ done: false })
    expect(s.list().done).toEqual([])

    const seen = marks(sid)
    s.send(sid, 'also handle the empty case')
    await wait(() => seen.has('working'))
    await turn(sid, 'Handled.')
    await wait(() => settled(sid))
    expect(loose(sid)!.done).toBe(false)
  })

  it('J5 moving a thread under another shows at once, and out again', async () => {
    const { s, wait, loose, settled, turn } = await open()
    const a = s.start('Build the billing page', { open: false })
    const b = s.start('Wire the billing API', { open: false })
    await turn(a, 'On it.')
    await turn(b, 'On it.')
    await wait(() => settled(a) && settled(b))

    // Under its own child is refused here, not sent.
    s.place(b, a)
    expect(s.thread(b)!.parent).toBe(a)
    expect(loose(b)).toBeUndefined()
    expect(s.thread(a)!.thing).toBe(true)
    expect(s.under(a).open.map((t) => t.id)).toEqual([b])
    expect(s.targets(a).map((t) => t.id)).not.toContain(b)
    s.place(a, b)
    expect(s.get().toasts.slice(-1)[0]).toMatchObject({ text: 'A thread cannot go under one of its own', tone: 'error' })
  })

  it('offline: an action shows at once and is confirmed after the connection returns', async () => {
    const { me, net, s, wait, loose, settled, turn } = await open()
    const sid = s.start('Why is the build slow', { open: true })
    await turn(sid, 'The cache is cold.')
    await wait(() => settled(sid))
    const title = async () => {
      const frame = (await (await me.fetch('/feed?kinds=session')).json()) as {
        rows: { id: string; title: string }[]
      }
      return frame.rows.find((r) => r.id === sid)?.title
    }

    net.offline(true)
    await wait(() => s.get().status === 'offline')
    s.rename(sid, 'Slow builds')
    expect(loose(sid)!.title).toBe('Slow builds')
    expect(s.get().pending).toHaveLength(1)
    await sleep(50)
    expect(loose(sid)!.title).toBe('Slow builds')
    expect(s.get().pending).toHaveLength(1)
    expect(await title()).toBe('Why is the build slow')

    net.offline(false)
    // The client tries again 1 to 5 seconds after the connection drops.
    await until(() => s.get().status === 'online' && !s.get().pending.length, 20_000)
    expect(await title()).toBe('Slow builds')
    expect(loose(sid)!.title).toBe('Slow builds')
    expect(s.get().toasts.filter((t) => t.tone === 'error')).toEqual([])
  })

  it('a refused write rolls back and lands in failures', async () => {
    const { s, wait, loose, settled, failures, turn } = await open()
    const sid = s.start('Why is the build slow', { open: false })
    await turn(sid, 'The cache is cold.')
    await wait(() => settled(sid))

    const other = s.start('Another', { open: false })
    s.place(sid, other)
    // Shown as asked, until the server says no.
    expect(loose(sid)).toBeUndefined()
    expect(s.thread(sid)!.parent).toBe(other)

    await wait(() => failures.length)
    expect(failures[0].entry).toMatchObject({ kind: 'mutation', name: 'thread.place' })
    expect(s.get().pending).toEqual([])
    expect(loose(sid)).toBeDefined()
    expect(s.thread(sid)!.parent).toBeNull()
    const said = s.get().toasts.filter((t) => t.tone === 'error')
    expect(said).toHaveLength(1)
    expect(said[0].text).toMatch(/^Could not move it: /)
  })

  it.todo('J5 the move is kept by the server: thread.place with parent is the Org lane’s (this stack answers only trackId)')
  it.todo('J6 Done on a thing closes the threads under it: the cascade is the Org lane’s; the page’s side is in things.test')
  it.todo('J7 a need with options answered from home: need.answer is the Org lane’s; the store’s side is in things.test')
  it.todo('a thread read and aged goes under Earlier: a server clock rule (Org tests), not the surface’s')
  it.todo('merging the pull request makes the thread done: the merge arrives from GitHub, which the stack does not run')
})
