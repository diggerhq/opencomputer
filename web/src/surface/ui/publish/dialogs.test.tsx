// @vitest-environment happy-dom
// What Publish and Save send: who and what was ticked, and the Doc that was read here, nothing else.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import {
  Refused,
  type Bot,
  type BotUse,
  type Row,
} from '@opencomputer/sdk/computer'
import { SurfaceContext } from '../../hooks'
import { Draft, emptyRows } from '../../store/rows'
import type { Surface } from '../../store/surface-store'
import type { ThreadView } from '../../store/views'
import { AudienceDialog } from './AudienceDialog'
import { PublishDialog } from './PublishDialog'

const used = (
  kind: BotUse['kind'],
  id: string,
  label: string,
  operation: BotUse['operation'],
): BotUse => ({
  kind,
  id,
  label,
  operation,
  first: '2026-12-01T00:00:00Z',
  last: '2026-12-02T00:00:00Z',
  suggested: operation === 'checkout',
})
const USES = [
  used('repository', '101', 'acme/api', 'checkout'),
  used('repository', '102', 'acme/infra', 'mint'),
  used('connection', 'conn_1', 'Linear as Dana', 'call'),
]
const API = { kind: 'repository', id: '101', rights: 'read' }

let root: Root
let client: QueryClient
const store = createStore(() => ({ rows: emptyRows(), me: 'usr_me', bots: {} }))
const surface = {
  store,
  me: 'usr_me',
  host: { platform: 'web', people: vi.fn() },
  botUses: vi.fn(),
  publishBot: vi.fn(),
  setAudience: vi.fn(),
  connectionOptions: vi.fn(),
  openThread: vi.fn(),
}
const onClose = vi.fn()

const put = (...rows: object[]) => {
  const d = new Draft(store.getState().rows)
  rows.forEach((r) => d.set(r as Row))
  store.setState({ rows: d.done() })
}
const doc = (text: string, rev: number) => ({
  kind: 'doc',
  id: 'cs_bot',
  version: rev,
  sessionId: 'cs_bot',
  trackId: 'cs_bot',
  rev,
  text,
  spans: [],
})
const session = (lastActiveAt: string) => ({
  kind: 'session',
  id: 'cs_bot',
  version: 1,
  title: 'Releases',
  bot: true,
  owner: { id: 'usr_me' },
  lastActiveAt,
})

const settle = () =>
  act(async () => {
    const pause = () => new Promise((done) => setTimeout(done, 10))
    do await pause()
    while (client.isFetching())
    await pause()
  })
const draw = async (dialog: ReactNode) => {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <SurfaceContext.Provider value={surface as unknown as Surface}>
          {dialog}
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
  await settle()
}
const all = (tag: string) => [...document.querySelectorAll<HTMLElement>(tag)]
const button = (text: string) => {
  const b = all('button').find((x) => x.textContent?.trim().startsWith(text))
  if (!b) throw new Error(`no button ${text}`)
  return b as HTMLButtonElement
}
const press = async (text: string) => {
  if (button(text).disabled) throw new Error(`cannot press ${text}`)
  act(() => button(text).click())
  await settle()
}
const box = (text: string) => {
  const label = all('label').find((l) => l.textContent?.includes(text))
  if (!label) throw new Error(`no row ${text}`)
  return document.getElementById((label as HTMLLabelElement).htmlFor)!
}
const tick = async (text: string) => {
  act(() => box(text).click())
  await settle()
}
const said = () => document.body.textContent ?? ''
const sent = () =>
  surface.publishBot.mock.lastCall as [string, Record<string, unknown>, string]

beforeEach(() => {
  vi.resetAllMocks()
  document.body.append(document.createElement('div'))
  root = createRoot(document.body.firstElementChild!)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  store.setState({ rows: emptyRows() })
  put(session('2026-12-02T00:00:00Z'), doc('As read', 4))
  surface.host.people.mockResolvedValue({
    org: 'Acme',
    members: [
      { id: 'usr_me', name: 'Dana' },
      { id: 'usr_tom', name: 'Tom' },
      { id: 'usr_mei', name: 'Mei' },
    ],
  })
  surface.botUses.mockResolvedValue({
    uses: USES,
    observedSince: null,
    nextCursor: null,
  })
  surface.publishBot.mockResolvedValue({ id: 'cs_new' })
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

describe('Publish', () => {
  const open = () =>
    draw(
      <PublishDialog
        bot={{ id: 'cs_bot', title: 'Releases' } as ThreadView}
        onClose={onClose}
      />,
    )

  it('gives only what it was seen to read until the person ticks more', async () => {
    await open()
    await press('Publish')
    expect(sent()[1]).toEqual({
      doc: 'As read',
      docRev: 4,
      audience: 'org',
      grants: [API],
    })
    expect(surface.openThread).toHaveBeenCalledWith('cs_new')
  })

  it('asks the same again when the platform could not answer yet, and anew after a no', async () => {
    const no = (code: string) =>
      surface.publishBot.mockRejectedValueOnce(new Refused(code, code))
    no('unavailable')
    no('invalid_request')
    await open()
    await press('Publish')
    expect(said()).toContain('Try again in a moment.')
    const [, , first] = sent()
    await press('Publish')
    expect(sent()[2]).toBe(first)
    expect(said()).not.toContain('Try again in a moment.')
    await press('Publish')
    expect(sent()[2]).not.toBe(first)
  })

  it('gives what is ticked, not what is unticked, to the people named', async () => {
    await open()
    await tick('acme/api')
    await tick('Linear as Dana')
    await tick('Only people I name')
    expect(button('Publish').disabled).toBe(true)
    await tick('Tom')
    await press('Publish')
    expect(sent()[1]).toMatchObject({
      audience: { people: ['usr_tom'] },
      grants: [{ kind: 'connection', id: 'conn_1', rights: 'use' }],
    })
  })

  it('lets it write only where that is ticked, and says what it gives', async () => {
    await open()
    expect(said()).not.toContain('can ask it to write there')
    await tick('Let it write there too')
    expect(said()).toContain('can ask it to write there')
    expect(said()).toContain('It can write to acme/api.')
    await press('Publish')
    expect(sent()[1].grants).toEqual([{ ...API, rights: 'write' }])
  })

  it('starts a repository ticked again as one to read', async () => {
    await open()
    await tick('Let it write there too')
    await tick('acme/api')
    await tick('acme/api')
    await press('Publish')
    expect(sent()[1].grants).toEqual([API])
  })

  it('is not changed by what the bot uses while it is open', async () => {
    await open()
    surface.botUses.mockResolvedValue({
      uses: [...USES, used('repository', '103', 'acme/secret', 'checkout')],
      observedSince: null,
      nextCursor: null,
    })
    act(() => put(session('2026-12-03T00:00:00Z')))
    await settle()
    await press('Publish')
    expect(sent()[1].grants).toEqual([API])
  })

  it('holds the Doc that was read, and asks which one when it changes', async () => {
    await open()
    act(() => put(doc('Written since', 5)))
    expect(button('Publish').disabled).toBe(true)
    await press('Keep this one')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'As read', docRev: 5 })
  })

  it('takes the new Doc when that is chosen', async () => {
    await open()
    act(() => put(doc('Written since', 5)))
    await press('Use the new one')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Written since', docRev: 5 })
  })

  it('asks the same when the platform knows of a change first', async () => {
    surface.publishBot.mockRejectedValueOnce(
      new Refused('conflict', 'rev_moved', { rev: 6 }),
    )
    await open()
    await press('Publish')
    expect(button('Publish').disabled).toBe(true)
    expect(button('Use the new one').disabled).toBe(true)
    const first = sent()[2]
    await press('Keep this one')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'As read', docRev: 6 })
    expect(sent()[2]).not.toBe(first)
  })

  it('says that what it used could not be read, not that there is nothing', async () => {
    surface.botUses.mockRejectedValueOnce(new Error('offline'))
    await open()
    expect(said()).toContain('What it has used could not be read.')
    expect(said()).not.toContain('Nothing yet')
    await press('Try again')
    expect(said()).toContain('acme/api')
  })

  it('stops at a page that fails, says so, and goes on when asked', async () => {
    const page = (uses: BotUse[], nextCursor: string | null) => ({
      uses,
      observedSince: null,
      nextCursor,
    })
    surface.botUses
      .mockResolvedValueOnce(page(USES.slice(0, 1), 'p2'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(page(USES.slice(1), null))
    await open()
    expect(surface.botUses).toHaveBeenCalledTimes(2)
    expect(said()).toContain('The rest of what it has used could not be read.')
    expect(button('Publish').disabled).toBe(false)
    await press('Try again')
    expect(surface.botUses).toHaveBeenLastCalledWith('cs_bot', 'p2')
    expect(said()).toContain('Linear as Dana')
    expect(said()).not.toContain('could not be read')
  })
})

describe('who can talk to it', () => {
  const open = (people: string[]) =>
    draw(
      <AudienceDialog
        bot={{ id: 'cs_pub', audience: { people } } as unknown as Bot}
        name="Releases"
        onClose={onClose}
      />,
    )

  it('saves the people ticked, without one who has left', async () => {
    await open(['usr_tom', 'usr_left'])
    await tick('Mei')
    await press('Save')
    expect(surface.setAudience).toHaveBeenCalledWith('cs_pub', {
      people: ['usr_tom', 'usr_mei'],
    })
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('says what to do when who is a member could not be checked, and who is none', async () => {
    const no = (code: string, reason: string) =>
      surface.setAudience.mockRejectedValueOnce(new Refused(code, reason))
    no('unavailable', 'unavailable')
    no('invalid_request', 'unknown_member')
    await open(['usr_tom'])
    await tick('Mei')
    await press('Save')
    expect(said()).toContain('Try again in a moment.')
    await press('Save')
    expect(said()).toContain('Someone you named is not in your organization')
  })

  it('asks for a name when the only one named has left', async () => {
    await open(['usr_left'])
    expect(button('Save').disabled).toBe(true)
  })

  it('says when the members could not be read', async () => {
    surface.host.people.mockRejectedValueOnce(new Error('offline'))
    await open(['usr_tom'])
    expect(said()).toContain('members could not be read')
    await press('Try again')
    expect(box('Tom').getAttribute('aria-checked')).toBe('true')
  })
})
