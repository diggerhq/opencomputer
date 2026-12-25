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

    // Done on the agent's word is the same Done: home, with Undo.
    s.openThread(sid)
    s.accept(loose(sid)!.finish!.id)
    expect(loose(sid)).toBeUndefined()
    expect(s.get().loc.thread).toBeNull()
    await wait(() => !s.get().pending.length)
    expect(s.list().done.map((x) => x.id)).toEqual([sid])
    expect(s.undoLast()).toBe(true)
    await wait(() => loose(sid) && !s.get().pending.length)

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
      const frame = (await (await me.fetch('/feed?kinds=session&things=1')).json()) as {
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

    // Under a thread the server does not have: what the surface's own check cannot see.
    s.client.mutate('thread.place', { sid, parent: 'cs_0000000000000000' }).settled.catch(() => {})
    // Shown as asked, until the server says no.
    expect(s.thread(sid)!.session.parentSession).toBe('cs_0000000000000000')

    await wait(() => failures.length)
    expect(failures[0].entry).toMatchObject({ kind: 'mutation', name: 'thread.place' })
    expect(s.get().pending).toEqual([])
    expect(loose(sid)).toBeDefined()
    expect(s.thread(sid)!.session.parentSession).toBeNull()
    const said = s.get().toasts.filter((t) => t.tone === 'error')
    expect(said).toHaveLength(1)
    expect(said[0].text).toMatch(/^Could not move it: /)
  })

  it('J5 the move is kept by the server, and Undo moves it back', async () => {
    const { s, wait, loose, settled, turn } = await open()
    const a = s.start('Build the billing page', { open: false })
    const b = s.start('Wire the billing API', { open: false })
    await turn(a, 'On it.')
    await turn(b, 'On it.')
    await wait(() => settled(a) && settled(b))

    s.place(b, a)
    await wait(() => !s.get().pending.length)
    // What the server holds, with nothing of ours on top.
    expect(s.get().base.session.get(b)!.parentSession).toBe(a)
    expect(s.get().base.session.get(a)!.thingSince).toBeTruthy()
    expect(s.list().things.map((t) => t.id)).toEqual([a])
    expect(s.under(a).open.map((t) => t.id)).toEqual([b])

    expect(s.undoLast()).toBe(true)
    await wait(() => !s.get().pending.length)
    expect(s.get().base.session.get(b)!.parentSession).toBeNull()
    expect(loose(b)).toBeDefined()
    // Once a thing, a thing: it stays under Things with nothing under it.
    expect(s.under(a).open).toEqual([])
  })

  it('J6 an agent starts a thread under its own; Done on the thing closes both, and one Undo opens both', async () => {
    const { s, wait, settled, agent, turn, computer } = await open()
    const top = s.start('Ship the billing page', { open: false })
    let child = ''
    await turn(top, 'Started a thread for the API.', async () => {
      const r = await agent<{ session: { id: string } }>(top, 'POST', '/sessions', { input: 'Wire the billing API' })
      child = r.session.id
    })
    await wait(() => settled(top) && s.thread(child))
    expect(s.thread(child)!.parent).toBe(top)
    expect(s.thread(top)!.thing).toBe(true)
    // The child asks; its need is on home under the thing.
    const t = await computer.turn(child)
    expect(t.input).toBe('Wire the billing API')
    await agent(child, 'PUT', `/work/threads/${child}/attention`, { what: 'Which currency?' })
    await wait(() => s.home().needsYou.some((r) => r.threadId === child && r.topId === top))

    s.done(top)
    expect(s.get().toasts.slice(-1)[0]).toMatchObject({ text: 'Marked done, with 1 under it' })
    await wait(() => !s.get().pending.length)
    expect(s.get().base.session.get(top)!.doneAt).toBeTruthy()
    expect(s.get().base.session.get(child)!.doneAt).toBeTruthy()
    // What it asked went with it.
    expect(s.home().needsYou).toEqual([])
    const sent = s.client.pending().get().length

    expect(s.undoLast()).toBe(true)
    await wait(() => s.get().base.session.get(top)?.doneAt === null && !s.get().pending.length)
    expect(sent).toBe(0)
    expect(s.get().base.session.get(child)!.doneAt).toBeNull()
    // One operation taken back, the need with it.
    const undone = [...s.get().base.op.values()].filter((o) => o.undoneBy)
    expect(undone.map((o) => o.name)).toEqual(['thread.done'])
    await wait(() => s.home().needsYou.some((r) => r.threadId === child))
  })

  it('J7 a need with options is answered from home, and opening it lands on the call that raised it', async () => {
    const { s, wait, agent, computer } = await open()
    const sid = s.start('Migrate the database', { open: false })
    const t = await computer.turn(sid)
    expect(t.input).toBe('Migrate the database')
    await agent(sid, 'PUT', `/work/threads/${sid}/attention`, {
      what: 'Drop the old column?',
      options: [{ label: 'Drop it', then: 'The column goes' }, { label: 'Keep it' }],
      recommend: 1,
      holds: 'the migration',
    })
    await wait(() => s.home().needsYou.length === 1)
    const row = s.home().needsYou[0]
    expect(row).toMatchObject({ kind: 'need', threadId: sid, what: 'Drop the old column?', holds: 'the migration' })
    expect(s.thread(sid)!.mark).toBe('needs')
    const need = s.get().rows.need.get(row.id)!
    expect(need.options?.map((o) => o.label)).toEqual(['Drop it', 'Keep it'])

    s.openThread(row.threadId, { at: row.atSeq, call: row.atCall })
    expect(s.get().arrive).toMatchObject({ sid, at: row.atSeq, call: row.atCall })
    s.openHome()
    // Opened again from the list, it is at its end: the arrival was once.
    expect(s.get().arrive).toBeNull()

    s.answerNeed(need.id, { option: 1 })
    // At once.
    expect(s.home().needsYou).toEqual([])
    await wait(() => !s.get().pending.length)
    expect(s.get().base.need.get(need.id)).toMatchObject({ state: 'answered', answer: { option: 1 } })
    // The agent is told: the answer is its next message.
    computer.say(sid, 'Asked.')
    computer.end(sid)
    const next = await computer.turn(sid)
    expect(next.input).toMatch(/Keep it/)
  })

  it.todo('a thread read and aged goes under Earlier: a server clock rule (Org tests), not the surface’s')
  it.todo('merging the pull request makes the thread done: the merge arrives from GitHub, which the stack does not run')
})
