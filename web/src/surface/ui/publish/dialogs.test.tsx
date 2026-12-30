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
const BEFORE = new Refused('conflict', 'already_published', {
  code: 'conflict',
  reason: 'already_published',
  bot: 'cs_before',
})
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
  readDoc: vi.fn(),
  setAudience: vi.fn(),
  connectionOptions: vi.fn(),
  openSettings: vi.fn(),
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
const letWrite = async (repository: string) => {
  const at = () =>
    document.querySelector<HTMLElement>(
      `[aria-label="What it may do in ${repository}"]`,
    )!
  const key = (el: Element) =>
    act(() => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      )
    })
  key(at())
  await settle()
  key(all('[role=option]').find((o) => o.textContent === 'Read and write')!)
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
    expect(surface.openSettings).toHaveBeenCalledWith('cs_new')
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
    await tick('Choose people')
    expect(button('Publish').disabled).toBe(true)
    await tick('Tom')
    await press('Publish')
    expect(sent()[1]).toMatchObject({
      audience: { people: ['usr_tom'] },
      grants: [{ kind: 'connection', id: 'conn_1', rights: 'use' }],
    })
  })

  it('lets it write only where that is chosen, and says what it gives', async () => {
    await open()
    expect(said()).not.toContain('Anyone who can talk to it can have it push')
    await letWrite('acme/api')
    expect(said()).toContain('Anyone who can talk to it can have it push')
    await press('Publish')
    expect(sent()[1].grants).toEqual([{ ...API, rights: 'write' }])
  })

  it('starts a repository ticked again as one to read', async () => {
    await open()
    await letWrite('acme/api')
    await tick('acme/api')
    await tick('acme/api')
    await press('Publish')
    expect(sent()[1].grants).toEqual([API])
  })

  it('leaves out what was refused when told to', async () => {
    surface.publishBot.mockRejectedValueOnce(
      new Refused('not_found', 'not_found', {
        grant: { kind: 'repository', id: '101' },
      }),
    )
    await open()
    await press('Publish')
    expect(said()).toContain('can’t reach acme/api')
    await press('Leave it out')
    await press('Publish')
    expect(sent()[1].grants).toEqual([])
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

  it('publishes the Doc as it is, until it is opened here', async () => {
    await open()
    act(() => put(doc('Written since', 5)))
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Written since', docRev: 5 })
  })

  it('holds the Doc that was read, and takes the new one when that is chosen', async () => {
    await open()
    await press('Read the Doc')
    await press('Done')
    act(() => put(doc('Written since', 5)))
    expect(button('Publish').disabled).toBe(true)
    await press('Use the new one')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Written since', docRev: 5 })
  })

  it('keeps what was changed here over a newer Doc when that is chosen', async () => {
    await open()
    await press('Read the Doc')
    await press('Edit')
    const field = document.querySelector('textarea')!
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(field, 'Mine')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await press('Done')
    act(() => put(doc('Written since', 5)))
    await press('Keep mine')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Mine', docRev: 5 })
  })

  it('gets the Doc the platform knows of, and publishes that one', async () => {
    surface.publishBot.mockRejectedValueOnce(
      new Refused('conflict', 'rev_moved', { rev: 6 }),
    )
    let come: (doc: object) => void = vi.fn()
    surface.readDoc.mockReturnValueOnce(
      new Promise<object>((done) => {
        come = done
      }),
    )
    await open()
    await press('Publish')
    expect(surface.readDoc).toHaveBeenCalledWith('cs_bot')
    expect(button('Publish').disabled).toBe(true)
    expect(document.querySelector('[role=alert]')).toBeNull()
    const first = sent()[2]
    come(doc('Newest', 6))
    await settle()
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Newest', docRev: 6 })
    expect(sent()[2]).not.toBe(first)
  })

  it('offers to get the Doc again when it could not be read', async () => {
    surface.publishBot.mockRejectedValueOnce(
      new Refused('conflict', 'rev_moved', { rev: 6 }),
    )
    surface.readDoc.mockRejectedValueOnce(new Error('offline'))
    surface.readDoc.mockResolvedValueOnce(doc('Newest', 6))
    await open()
    await press('Publish')
    expect(button('Publish').disabled).toBe(true)
    await press('Try again')
    await press('Publish')
    expect(sent()[1]).toMatchObject({ doc: 'Newest', docRev: 6 })
  })

  it('is sent once, however often it is pressed', async () => {
    surface.publishBot.mockReturnValue(new Promise(() => {}))
    await open()
    await press('Publish')
    expect(button('Publish').disabled).toBe(true)
    act(() => {
      button('Publish').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          metaKey: true,
          bubbles: true,
        }),
      )
    })
    await settle()
    expect(surface.publishBot).toHaveBeenCalledTimes(1)
  })

  it('opens the one published before instead of publishing again', async () => {
    surface.publishBot.mockRejectedValueOnce(BEFORE)
    await open()
    await press('Publish')
    expect(all('button').some((b) => b.textContent === 'Publish')).toBe(false)
    expect(document.activeElement).toBe(button('Open it'))
    await press('Open it')
    expect(surface.openSettings).toHaveBeenCalledWith('cs_before')
    expect(surface.publishBot).toHaveBeenCalledTimes(1)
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
})
