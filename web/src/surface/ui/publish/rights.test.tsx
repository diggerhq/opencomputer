// @vitest-environment happy-dom
// What a published bot's owner reads before a yes is all that it gives, and a secret is given by its value.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { Row } from '@opencomputer/sdk/computer'
import { SurfaceContext, useS } from '../../hooks'
import { Draft, emptyRows } from '../../store/rows'
import type { Surface } from '../../store/surface-store'
import type { ThreadView } from '../../store/views'
import { NeedRowView } from '../Home'
import { BotAsks } from './BotAsks'
import { PublishedSections } from './PublishedSections'

type Rights = 'read' | 'write'
const WRITE = 'Let Releases push to acme/api, and merge pull requests there?'
const SECRET = {
  kind: 'secret',
  id: 'STRIPE_KEY',
  name: 'STRIPE_KEY',
  label: 'STRIPE_KEY',
  rights: 'use',
}
const bot = { id: 'cs_bot', title: 'Releases' } as ThreadView

let root: Root
beforeEach(() => {
  document.body.append(document.createElement('div'))
  root = createRoot(document.body.firstElementChild!)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
})

const answer = vi.fn()
const put = vi.fn()
const draw = async (
  what: ReactNode,
  { asked, given }: { asked?: Rights | 'secret'; given?: Rights },
) => {
  const d = new Draft(emptyRows())
  if (asked)
    d.set({
      kind: 'need',
      id: 'nd_ask',
      version: 1,
      sessionId: 'cs_bot',
      state: 'open',
      what: asked === 'write' ? WRITE : 'Let Releases read acme/api?',
      options: [{ label: 'Yes' }, { label: 'No' }],
      createdAt: '2026-12-01T00:00:00Z',
      proposal: {
        kind: 'repository',
        id: '101',
        name: 'acme/api',
        label: 'acme/api',
        rights: asked,
        ...(asked === 'secret' ? SECRET : {}),
        audience: 'org',
        asked: {
          sessionId: 'cs_chat',
          reason: 'to fix it',
          at: '2026-12-01T00:00:00Z',
        },
      },
    } as unknown as Row)
  const store = createStore(() => ({
    rows: d.done(),
    me: 'usr_me',
    bots: { cs_bot: { id: 'cs_bot', state: 'published', audience: 'org' } },
  }))
  const surface = {
    store,
    me: 'usr_me',
    host: { platform: 'web', people: vi.fn() },
    bots: {
      needs: { answer },
      grants: {
        put,
        list: vi.fn().mockResolvedValue({
          rev: 1,
          grants: given
            ? [
                {
                  kind: 'repository',
                  id: '101',
                  name: 'acme/api',
                  label: 'acme/api',
                  rights: given,
                  available: true,
                  addedAt: '2026-12-01T00:00:00Z',
                },
              ]
            : [],
        }),
      },
      conversations: {
        list: vi
          .fn()
          .mockResolvedValue({ conversations: [], nextCursor: null }),
      },
    },
  } as unknown as Surface
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SurfaceContext.Provider value={surface}>
          {what}
        </SurfaceContext.Provider>
      </QueryClientProvider>,
    ),
  )
  await act(() => new Promise((done) => setTimeout(done, 30)))
  return document.body.textContent ?? ''
}

it('asks for a write in the platform’s words, and says read only of a read', async () => {
  const write = await draw(<BotAsks bot={bot} />, { asked: 'write' })
  expect(write).toContain(WRITE)
  expect(write).not.toMatch(/read/i)
  expect(await draw(<BotAsks bot={bot} />, { asked: 'read' })).toContain(
    'Read only.',
  )
})

it('lists a repository it can push to as that', async () => {
  const listed = <PublishedSections bot={bot} />
  const read = await draw(listed, { given: 'read', asked: 'write' })
  expect(read).toContain('Read only')
  expect(read).toContain('Asked to write to it')
  act(() => root.unmount())
  root = createRoot(document.body.firstElementChild!)
  const write = await draw(listed, { given: 'write' })
  expect(write).toContain('Can read, push and merge')
  expect(write).not.toContain('Read only')
})

const Row = () => {
  const need = useS((s) => s.rows.need.get('nd_ask'))!
  return <NeedRowView need={need} text={need.what} meta="" onOpen={() => {}} />
}

it('offers a yes to a write on Home only under the whole of what it gives', async () => {
  expect(await draw(<Row />, { asked: 'read' })).toContain('Yes')
  expect(await draw(<Row />, { asked: 'write' })).not.toContain('Yes')
})

it('takes a secret’s value where it is asked for, and no yes without one', async () => {
  put.mockResolvedValue({ rev: 2, grants: [] })
  await draw(<BotAsks bot={bot} />, { asked: 'secret' })
  const yes = document.querySelector('button')!
  expect(yes.disabled).toBe(true)
  const field = document.querySelector('input')!
  expect(field.type).toBe('password')
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(field, 'rk_test')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    yes.click()
    await Promise.resolve()
  })
  expect(put).toHaveBeenCalledWith(
    'cs_bot',
    { kind: 'secret', id: 'STRIPE_KEY' },
    { rev: 1, value: 'rk_test' },
  )
  expect(answer).not.toHaveBeenCalled()
  // Closed here at once, and its value with it.
  expect(document.querySelector('input')).toBeNull()
})
